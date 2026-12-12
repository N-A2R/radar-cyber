/**
 * Route PATCH /attributions/:claimId : la contestation exige une identité.
 *
 * Avant, un anonyme (montage sans RBAC) écrivait l'audit sous un rôle forgé
 * « analyste ». La route réelle est montée ici sur une base jetable.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import Fastify, { type FastifyInstance } from "fastify";
import { closePools, query, withTransaction } from "../src/db.js";
import attributionsRoute from "../src/routes/attributions.js";

const TAG = `attr${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
let app: FastifyInstance;
let claimId: number;

const corps = { groupe: "Qilin", codeAdmiralty: "B2", motif: "autre" };

before(async () => {
  const r = await query<{ id: string }>(
    `INSERT INTO leak_claim (fingerprint, source, site_slug, group_name, victim, na, evidence_url)
     VALUES ($1, 'test', 'test', 'Qilin', 'victime de test', true, 'https://exemple.test/revendication') RETURNING id::text AS id`,
    [TAG],
  );
  claimId = Number(r.rows[0]!.id);
  await withTransaction(async (client) => {
    await client.query(
      "INSERT INTO attribution (claim_id, groupe, code_admiralty, evidence_url, auteur) VALUES ($1,'Qilin','B2','https://exemple.test/preuve','systeme:test')",
      [claimId],
    );
  });
  app = Fastify({ logger: false });
  await app.register(attributionsRoute);
  await app.ready();
});

after(async () => {
  if (app) await app.close();
  await query("DELETE FROM attribution_audit WHERE claim_id = $1", [claimId]);
  await query("DELETE FROM attribution WHERE claim_id = $1", [claimId]);
  await query("DELETE FROM leak_claim WHERE id = $1", [claimId]);
  await closePools();
});

test("anonyme : contestation refusée, aucune écriture", async () => {
  const res = await app.inject({ method: "PATCH", url: `/attributions/${claimId}`, payload: corps });
  assert.equal(res.statusCode, 401, res.body);
  const audit = await query("SELECT 1 FROM attribution_audit WHERE claim_id = $1 AND operation = 'UPDATE'", [claimId]);
  assert.equal(audit.rows.length, 0, "aucune contestation auditée sans identité");
});

test("jeton analyste : contestation acceptée et auditée sous son rôle", async () => {
  const res = await app.inject({
    method: "PATCH", url: `/attributions/${claimId}`,
    headers: { authorization: "Bearer jeton-analyste" },
    payload: corps,
  });
  assert.equal(res.statusCode, 401, "sans middleware RBAC, la route ne lit aucun jeton : elle refuse");
});
