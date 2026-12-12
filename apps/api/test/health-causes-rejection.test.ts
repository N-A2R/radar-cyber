/**
 * `/health/causes` — la requête colonnes est lancée en parallèle dès le
 * début du handler mais awaitée seulement après sources/runs. Si l'une de
 * celles-ci rejette entre-temps, la promesse colonnes ne doit pas devenir
 * un unhandledRejection (qui arrête le serveur), et son erreur doit
 * toujours se propager quand elle est awaitée.
 *
 * `mock.module` exige `--experimental-test-module-mocks`, absent des flags
 * du lanceur par défaut : ce test se relance donc en sous-processus avec
 * le flag, `db.js` remplacé par un faux `query` dont les promesses sont
 * rejetées par le test lui-même, dans l'ordre du bug — aucune horloge.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mock, test } from "node:test";
import { fileURLToPath } from "node:url";
import Fastify from "fastify";

const MARQUE = "HEALTH_CAUSES_REJECTION_CHILD";
const SELF = fileURLToPath(import.meta.url);

type Deferred<T> = {
  promesse: Promise<T>;
  resoudre: (v: T) => void;
  rejeter: (e: unknown) => void;
};

type Resultat = { rows: unknown[]; rowCount: number };

function deferred<T>(): Deferred<T> {
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  return { promesse: promise, resoudre: resolve, rejeter: reject };
}

/** État d'un scénario : les deux requêtes en vol et leur signal d'appel. */
function nouvelEtat() {
  return {
    colonnes: deferred<Resultat>(),
    sources: deferred<Resultat>(),
    colonnesAppelee: deferred<void>(),
    sourcesAppelee: deferred<void>(),
  };
}

/** Laisse l'event loop tourner : c'est là que Node émettrait unhandledRejection. */
async function tours(n = 5): Promise<void> {
  for (let i = 0; i < n; i++) {
    const { promise, resolve } = Promise.withResolvers<void>();
    setImmediate(resolve);
    await promise;
  }
}

test("un échec sources avant l'await final ne produit pas d'unhandledRejection", async () => {
  if (process.env[MARQUE] !== "1") {
    const env: NodeJS.ProcessEnv = { ...process.env, [MARQUE]: "1" };
    // Hérité du processus parent lancé par --test, il ferait croire à
    // l'enfant qu'un runner tourne déjà : ses fichiers seraient sautés.
    delete env.NODE_TEST_CONTEXT;
    execFileSync(
      process.execPath,
      ["--experimental-test-module-mocks", "--test", "--import", "tsx", SELF],
      {
        cwd: fileURLToPath(new URL("../", import.meta.url)),
        env,
        stdio: "inherit",
        timeout: 60_000,
      },
    );
    return;
  }

  let mode: "sources" | "colonnes" = "sources";
  let etat = nouvelEtat();
  const fausseQuery = (sql: string): Promise<Resultat> => {
    if (sql.includes("information_schema.columns")) {
      etat.colonnesAppelee.resoudre();
      return etat.colonnes.promesse;
    }
    if (sql.includes("FROM source s")) {
      etat.sourcesAppelee.resoudre();
      return mode === "sources" ? etat.sources.promesse : Promise.resolve({ rows: [], rowCount: 0 });
    }
    return Promise.resolve({ rows: [], rowCount: 0 });
  };
  mock.module("../src/db.js", { cache: false, exports: { query: fausseQuery } });

  const unhandled: unknown[] = [];
  const ecouteur = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", ecouteur);

  // Import dynamique indispensable : mock.module doit remplacer db.js avant
  // que la route (et health-detail) ne chargent son `query`.
  const { default: healthCausesRoute } = await import("../src/routes/health-causes.js");
  const app = Fastify({ logger: false });
  await app.register(healthCausesRoute);
  try {
    // Colonnes rejette pendant que le handler attend encore sources, puis
    // sources rejette à son tour : sans handler immédiat sur la promesse
    // colonnes, la première des deux partirait en unhandledRejection.
    mode = "sources";
    const res1Promise = app.inject({ method: "GET", url: "/health/causes" });
    await etat.colonnesAppelee.promesse;
    await etat.sourcesAppelee.promesse;
    etat.colonnes.rejeter(new Error("colonnes HS"));
    etat.sources.rejeter(new Error("sources HS"));
    const res1 = await res1Promise;
    assert.equal(res1.statusCode, 500);
    await tours();
    assert.deepEqual(unhandled, []);

    // L'erreur colonnes elle-même n'est pas avalée : awaitée au bout du
    // handler, elle produit toujours un 500.
    mode = "colonnes";
    etat = nouvelEtat();
    const res2Promise = app.inject({ method: "GET", url: "/health/causes" });
    await etat.colonnesAppelee.promesse;
    await etat.sourcesAppelee.promesse;
    etat.colonnes.rejeter(new Error("colonnes HS"));
    const res2 = await res2Promise;
    assert.equal(res2.statusCode, 500);
    await tours();
    assert.deepEqual(unhandled, []);
  } finally {
    process.removeListener("unhandledRejection", ecouteur);
    await app.close();
  }
});
