/**
 * Course révoquée entre résolution et consommation : l'UPDATE de quota ne
 * matche plus de ligne. Ce n'est pas un dépassement (429) mais un refus
 * d'identité (401). Base simulée : aucun accès réel.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { closePools, pool } from "../src/db.js";
import { consumeApiKey } from "../src/api-key.js";

after(async () => { await closePools(); });

test("clé révoquée entre résolution et consommation : 401, pas 429", async (t) => {
  t.mock.method(pool, "query", async (text: string) => {
    if (String(text).includes("UPDATE api_key")) return { rows: [], rowCount: 0 };
    return { rows: [{ used: 0, quota: 10, revoked_at: new Date().toISOString(), reset_at: new Date().toISOString() }], rowCount: 1 };
  });
  const cle = { id: 1, name: "k", prefix: "p", scope: "read", quota: 10, owner: { id: 1 } } as never;
  await assert.rejects(consumeApiKey(cle), (e: { statusCode?: number }) => e.statusCode === 401);
});
