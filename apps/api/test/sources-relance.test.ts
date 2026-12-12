/**
 * Route admin POST /api/sources/:id/collecte — journal avant lancement.
 *
 * Isolation : source fabriquée et compte jetable, préfixés. Le journal est
 * append-only : le runner détruit la base jetable en fin de suite.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { closePools, query } from "../src/db.js";
import { hashSessionToken } from "../src/auth.js";
import sourcesRoute from "../src/routes/sources.js";

const TAG = `rel${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
const SOURCE_ID = String(900_000_000 + Math.floor(Math.random() * 1e8));
const ADMIN_EMAIL = `admin-${TAG}@relance-test.local`;
const ADMIN_TOKEN = `tok-admin-${TAG}`;

after(async () => {
  await query("DELETE FROM app_user WHERE email = $1", [ADMIN_EMAIL]);
  await closePools();
});

async function appAvecLanceur(comportement: () => boolean) {
  const app = Fastify();
  const appels: string[] = [];
  app.decorate("lanceurCollecte", (id: string) => {
    appels.push(id);
    return comportement();
  });
  await app.register(sourcesRoute, { prefix: "/api" });
  await app.ready();
  return { app, appels };
}

test("fixtures : une source active et un admin", async () => {
  await query(
    "INSERT INTO source (id, name, family, url, enabled, pret_a_collecter) VALUES ($1,$2,'ransomware','https://exemple.test/relance',true,true)",
    [SOURCE_ID, `Source relance ${TAG}`],
  );
  const r = await query<{ id: number }>(
    "INSERT INTO app_user (email, password_hash, role) VALUES ($1,'x','admin') RETURNING id",
    [ADMIN_EMAIL],
  );
  await query(
    "INSERT INTO app_session (token, user_id, expires_at) VALUES ($1,$2, now() + interval '1 hour')",
    [hashSessionToken(ADMIN_TOKEN), Number(r.rows[0]!.id)],
  );
});

test("relance : la trace est commise avant le lancement", async () => {
  const { app, appels } = await appAvecLanceur(() => true);
  try {
    const res = await app.inject({
      method: "POST", url: `/api/sources/${SOURCE_ID}/collecte`,
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    });
    assert.equal(res.statusCode, 202, res.body);
    assert.deepEqual(appels, [SOURCE_ID]);
    const traces = await query(
      "SELECT id FROM journal WHERE subject = $1 AND kind = 'source.changed'", [SOURCE_ID],
    );
    assert.equal(traces.rows.length, 1, "la relance est tracée");
  } finally {
    await app.close();
  }
});

test("refus du journal : le lanceur n'est jamais appelé", async () => {
  await query(
    `CREATE OR REPLACE FUNCTION test_refus_journal_${TAG.replace(/\W/g, "")}() RETURNS trigger AS $$
     BEGIN RAISE EXCEPTION 'journal refusé (test)'; END; $$ LANGUAGE plpgsql`,
  );
  const fn = `test_refus_journal_${TAG.replace(/\W/g, "")}`;
  await query(`CREATE TRIGGER refus_journal BEFORE INSERT ON journal FOR EACH ROW EXECUTE FUNCTION ${fn}()`);
  const { app, appels } = await appAvecLanceur(() => true);
  try {
    const res = await app.inject({
      method: "POST", url: `/api/sources/${SOURCE_ID}/collecte`,
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    });
    assert.equal(res.statusCode, 500, res.body);
    assert.deepEqual(appels, [], "aucun lancement si la trace est refusée");
  } finally {
    await app.close();
    await query("DROP TRIGGER refus_journal ON journal");
    await query(`DROP FUNCTION ${fn}()`);
  }
});

test("refus du lanceur : 409 et la trace est annulée", async () => {
  const { app } = await appAvecLanceur(() => false);
  try {
    const avant = await query<{ n: string }>(
      "SELECT count(*) AS n FROM journal WHERE subject = $1 AND kind = 'source.changed'", [SOURCE_ID],
    );
    const res = await app.inject({
      method: "POST", url: `/api/sources/${SOURCE_ID}/collecte`,
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    });
    assert.equal(res.statusCode, 409, res.body);
    const apres = await query<{ n: string }>(
      "SELECT count(*) AS n FROM journal WHERE subject = $1 AND kind = 'source.changed'", [SOURCE_ID],
    );
    assert.equal(apres.rows[0]!.n, avant.rows[0]!.n, "la trace de la relance avortée est annulée");
  } finally {
    await app.close();
  }
});
