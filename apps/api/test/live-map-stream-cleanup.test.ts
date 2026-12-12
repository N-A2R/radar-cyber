/**
 * Régression live-map/stream, même défaut que stream-db-error.test.ts :
 * 1. le client partait pendant `await auditerFluxSse()` alors que les handlers
 *    `close`/`error` n'étaient attachés qu'après : `cleanup()` ne tournait
 *    jamais, le compteur de clients restait incrémenté et les timers SSE
 *    étaient créés sur une connexion morte ;
 * 2. une erreur DB du poll après `reply.hijack()` doit terminer la réponse et
 *    arrêter les timers.
 * `pool.query` est doublé et les timers sont pilotés : aucun PostgreSQL ni
 * attente réelle n'est requis.
 */
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import type { FastifyInstance } from "fastify";

process.env.NODE_ENV = "test";
process.env.DATABASE_URL ??= "postgres://radar:radar@127.0.0.1:1/radar";
// Un seul client autorisé : une 2e connexion acceptée prouve que le compteur
// est revenu à 0.
process.env.LIVE_MAP_MAX_CLIENTS = "1";

// Imports différés obligatoires : db.ts lit DATABASE_URL au chargement du
// module, les variables ci-dessus doivent être posées avant (même contrainte
// que test/stream-db-error.test.ts).
const { pool } = await import("../src/db.js");
const { default: liveMapRoute } = await import("../src/routes/live-map.js");
const { default: Fastify } = await import("fastify");

type Compte = { handles: Map<unknown, number>; cleared: Set<unknown> };

/** Trace les intervals créés et nettoyés par le code de la route. */
function espionnerIntervals(): { compte: Compte; restaurer: () => void; arreterTout: () => void } {
  const compte: Compte = { handles: new Map(), cleared: new Set() };
  const set = globalThis.setInterval;
  const clear = globalThis.clearInterval;
  globalThis.setInterval = ((fn: (...a: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    const handle = set(fn, ms, ...args);
    compte.handles.set(handle, ms ?? 0);
    return handle;
  }) as typeof setInterval;
  globalThis.clearInterval = ((handle?: unknown) => {
    if (handle) compte.cleared.add(handle);
    return clear(handle as NodeJS.Timeout);
  }) as typeof clearInterval;
  return {
    compte,
    restaurer: () => {
      globalThis.setInterval = set;
      globalThis.clearInterval = clear;
    },
    // Filet de sécurité du test : aucun interval ne doit retenir le process.
    arreterTout: () => {
      for (const handle of compte.handles.keys()) clear(handle as NodeJS.Timeout);
    },
  };
}

/** Intervals SSE (poll 2 s, heartbeat 20 s) encore vivants. */
function timersSseVivants(compte: Compte): number[] {
  return [...compte.handles.entries()]
    .filter(([handle, ms]) => (ms === 2000 || ms === 20000) && !compte.cleared.has(handle))
    .map(([, ms]) => ms);
}

async function demarrer(): Promise<{ app: FastifyInstance; url: string }> {
  const app = Fastify({ logger: false, forceCloseConnections: true });
  await app.register(liveMapRoute);
  await app.listen({ port: 0, host: "127.0.0.1" });
  const adresse = app.server.address();
  assert.ok(adresse && typeof adresse === "object");
  return { app, url: `http://127.0.0.1:${adresse.port}/live-map/stream` };
}

test("départ client pendant l'audit : compteur et timers libérés", { timeout: 10_000 }, async () => {
  const auditDemarre = Promise.withResolvers<void>();
  const auditLibere = Promise.withResolvers<void>();
  const doublure = (async (text: string) => {
    if (text.includes("INSERT INTO access_log")) {
      auditDemarre.resolve();
      await auditLibere.promise;
    }
    return { rows: [], rowCount: 0 };
  }) as unknown as typeof pool.query;
  const panne = mock.method(pool, "query", doublure);
  const espion = espionnerIntervals();
  const closeServeur = Promise.withResolvers<void>();
  const app = Fastify({ logger: false, forceCloseConnections: true });
  // Observateur test : signale le moment où le serveur voit la déconnexion,
  // sans interférer avec les handlers de la route.
  app.addHook("onRequest", async (req, reply) => {
    req.raw.once("close", () => closeServeur.resolve());
    reply.raw.once("close", () => closeServeur.resolve());
  });
  await app.register(liveMapRoute);
  await app.listen({ port: 0, host: "127.0.0.1" });
  const adresse = app.server.address();
  assert.ok(adresse && typeof adresse === "object");
  const url = `http://127.0.0.1:${adresse.port}/live-map/stream`;

  try {
    const premier = new AbortController();
    const enVol = fetch(url, { signal: premier.signal }).then(() => undefined, () => undefined);
    await auditDemarre.promise;
    // Le client part pendant que l'audit (INSERT) est encore en vol.
    premier.abort();
    await enVol;
    // Attend que le serveur ait livré la déconnexion avant de libérer l'audit :
    // sinon la course rend le test non déterministe.
    await closeServeur.promise;
    auditLibere.resolve();
    // Laisse le handler poursuivre après la résolution de l'audit.
    await new Promise((r) => setImmediate(r));

    assert.deepEqual(timersSseVivants(espion.compte), [], "timers SSE encore actifs après le départ du client");

    const second = new AbortController();
    try {
      const res = await fetch(url, { signal: second.signal });
      assert.equal(res.status, 200, "compteur live-map non libéré après le départ du client");
    } finally {
      second.abort();
    }
  } finally {
    espion.restaurer();
    espion.arreterTout();
    panne.mock.restore();
    await app.close();
  }
});

test("erreur DB du poll après hijack : flux terminé et timers arrêtés", { timeout: 10_000 }, async () => {
  mock.timers.enable({ apis: ["setInterval"] });
  let selects = 0;
  let panneArmee = true;
  const doublure = (async (text: string) => {
    if (text.includes("FROM event")) {
      selects++;
      if (panneArmee) {
        panneArmee = false;
        throw new Error("panne DB simulée");
      }
    }
    return { rows: [], rowCount: 0 };
  }) as unknown as typeof pool.query;
  const panne = mock.method(pool, "query", doublure);
  const espion = espionnerIntervals();
  const { app, url } = await demarrer();

  try {
    const res = await fetch(url);
    assert.equal(res.status, 200);
    mock.timers.tick(2000); // premier poll : erreur DB -> cleanup
    await new Promise((r) => setImmediate(r));
    // Se résout seulement si cleanup() termine la réponse après l'erreur DB.
    const texte = await res.text();
    assert.match(texte, /: connected/);
    assert.equal(selects, 1);
    assert.deepEqual(timersSseVivants(espion.compte), [], "timers SSE encore actifs après l'erreur DB");

    mock.timers.tick(40_000); // aucun poll ne doit repartir
    assert.equal(selects, 1);
  } finally {
    espion.restaurer();
    espion.arreterTout();
    panne.mock.restore();
    mock.timers.reset();
    await app.close();
  }
});
