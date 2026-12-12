/**
 * Matrice de rôles appliquée route par route, et traçabilité des refus.
 *
 * Le serveur de test n'enregistre que quelques routes, mais ce sont les vraies
 * règles de `POLITIQUE_ACCES` qui sont exercées : un changement de niveau
 * dans la matrice change immédiatement le résultat de ces appels.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import Fastify, { type FastifyInstance } from "fastify";
import { hashSessionToken } from "../src/auth.js";
import { HISTORIQUE_HASHE, lireAcces } from "../src/security/access-log.js";
import { closePools, query } from "../src/db.js";
import { installErrorHandler } from "../src/errors.js";
import { installAccessControl, installIdentityResolution } from "../src/security/rbac.js";
import { lireJournal } from "../src/journal/index.js";

const TAG = `rbac${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const TOKENS: Record<string, string> = {};
const IDS: Record<string, number> = {};

let app: FastifyInstance;

before(async () => {
  for (const role of ["lecteur", "analyste", "admin"]) {
    const email = `${role}-${TAG}@rbac.test`;
    const u = await query<{ id: number }>(
      "INSERT INTO app_user (email, password_hash, role) VALUES ($1,'x',$2) RETURNING id",
      [email, role],
    );
    IDS[role] = Number(u.rows[0]!.id);
    TOKENS[role] = `tok-${role}-${TAG}`;
    await query(
      "INSERT INTO app_session (token, user_id, expires_at) VALUES ($1,$2, now() + interval '1 hour')",
      [hashSessionToken(TOKENS[role]!), IDS[role]],
    );
  }

  app = Fastify({ logger: false });
  installErrorHandler(app);
  installIdentityResolution(app);
  installAccessControl(app);
  const reponse = async () => ({ ok: true });
  app.get("/api/health", reponse);
  app.get("/api/orgs/liees", reponse);
  app.get("/api/review/queue", reponse);
  app.get("/api/audit/acces", reponse);
  app.post("/api/rectifications", reponse);
  await app.ready();
});

after(async () => {
  if (app) await app.close();
  await query("DELETE FROM app_session WHERE user_id = ANY($1::int[])", [Object.values(IDS)]);
  await query("DELETE FROM app_user WHERE id = ANY($1::int[])", [Object.values(IDS)]);
  await closePools();
});

function headers(role?: string) {
  return role ? { authorization: `Bearer ${TOKENS[role]}` } : {};
}

test("lecture publique sans jeton, avec identifiant de corrélation rendu", async () => {
  const res = await app.inject({ method: "GET", url: "/api/health", headers: { "x-request-id": "test-rbac-1" } });
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers["x-request-id"], "test-rbac-1");
});

test("lecture lecteur : anonyme 401, tous les rôles authentifiés passent", async () => {
  assert.equal((await app.inject({ method: "GET", url: "/api/orgs/liees" })).statusCode, 401);
  for (const role of ["lecteur", "analyste", "admin"]) {
    const res = await app.inject({ method: "GET", url: "/api/orgs/liees", headers: headers(role) });
    assert.equal(res.statusCode, 200, `${role} devrait lire la fiche`);
  }
});

test("file de revue : lecteur 403, analyste et admin 200", async () => {
  const lecteur = await app.inject({ method: "GET", url: "/api/review/queue", headers: headers("lecteur") });
  assert.equal(lecteur.statusCode, 403);
  assert.match(lecteur.json().error.message, /analyste requis/);
  for (const role of ["analyste", "admin"]) {
    assert.equal((await app.inject({ method: "GET", url: "/api/review/queue", headers: headers(role) })).statusCode, 200);
  }
});

test("audit des accès : admin seul", async () => {
  assert.equal((await app.inject({ method: "GET", url: "/api/audit/acces", headers: headers("analyste") })).statusCode, 403);
  assert.equal((await app.inject({ method: "GET", url: "/api/audit/acces", headers: headers("admin") })).statusCode, 200);
});

test("jeton invalide ou expiré : 401, pas de contournement par rôle", async () => {
  const res = await app.inject({
    method: "GET", url: "/api/audit/acces", headers: { authorization: "Bearer jeton-inexistant" },
  });
  assert.equal(res.statusCode, 401);
});

test("route API non déclarée : 404 et refus audité", async () => {
  const res = await app.inject({ method: "GET", url: "/api/route-oubliée", headers: { "x-request-id": "rbac-inconnue" } });
  assert.equal(res.statusCode, 404);
  const { rows } = await query<{ decision: string; motif: string; statut: number; ip_hash: string; ip: string | null }>(
    "SELECT decision, motif, statut, ip_hash, ip FROM access_log WHERE correlation_id=$1",
    ["rbac-inconnue"],
  );
  assert.equal(rows[0]?.decision, "refuse");
  assert.equal(rows[0]?.statut, 404);
  assert.match(rows[0]?.motif ?? "", /non déclarée/);
  assert.match(rows[0]?.ip_hash ?? "", /^[0-9a-f]{32}$/, "l'empreinte reste pour corrélation");
  assert.equal(typeof rows[0]?.ip, "string", "l'IP est aussi écrite en clair pour les nouveaux accès");
});

test("les lignes historiques hashées gardent un libellé explicite à la relecture", async () => {
  const correlationId = `hist-${TAG}`;
  await query(
    `INSERT INTO access_log
       (methode, route, statut, decision, motif, niveau_requis, role, user_id,
        acteur, ip_hash, user_agent_hash, correlation_id, duree_ms)
     VALUES ('GET','/api/health',200,'autorise',NULL,'public',NULL,NULL,'anonyme',$1,NULL,$2,0)`,
    ["abcdef0123456789abcdef0123456789", correlationId],
  );
  const { items } = await lireAcces({ correlationId });
  assert.equal(items[0]?.ip, HISTORIQUE_HASHE);
  assert.equal(items[0]?.userAgent, HISTORIQUE_HASHE);
  assert.equal(items[0]?.ip_hash, "abcdef0123456789abcdef0123456789");
});

test("chaque refus est aussi un fait du journal de vérité", async () => {
  const refus = await app.inject({
    method: "GET", url: "/api/review/queue", headers: { ...headers("lecteur"), "x-request-id": "rbac-refus-journal" },
  });
  assert.equal(refus.statusCode, 403);
  const entrees = await lireJournal({ kind: "acces.refus", subject: "acces:rbac-refus-journal" });
  assert.equal(entrees.length, 1);
  assert.equal(entrees[0]?.payload.statut, 403);
  assert.equal(entrees[0]?.payload.role, "lecteur");
});

test("les lignes du journal des accès ne se réécrivent pas", async () => {
  await assert.rejects(
    query("UPDATE access_log SET statut=200 WHERE correlation_id='rbac-inconnue'"),
    /ne se réécrivent pas/,
  );
});

test("une clé API valide n'écrase pas la session présente (précédence session)", async () => {
  const { generateApiKey, hashApiKey } = await import("../src/api-key.js");
  const cle = generateApiKey();
  const r = await query<{ id: number }>(
    `INSERT INTO api_key (user_id, name, key_hash, key_prefix, scope, quota)
     VALUES ($1, $2, $3, $4, 'read', 10) RETURNING id`,
    [IDS.admin, `cle-${TAG}`, hashApiKey(cle), cle.slice(0, 12)],
  );
  try {
    const avecBoth = await app.inject({
      method: "GET", url: "/api/audit/acces",
      headers: { authorization: `Bearer ${TOKENS.lecteur}`, "x-api-key": cle },
    });
    assert.equal(avecBoth.statusCode, 403, "la session lecteur l'emporte sur la clé admin");
  } finally {
    await query("DELETE FROM api_key WHERE id = $1", [r.rows[0]!.id]);
  }
});
