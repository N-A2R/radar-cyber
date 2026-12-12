import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { mock } from "node:test";
import { pool } from "../src/db.js";
import streamRoute from "../src/routes/stream.js";

test("Last-Event-ID alert-N reprend le curseur d'alerte", { timeout: 15_000 }, async () => {
  const alerte = Promise.withResolvers<unknown[]>();
  mock.method(pool, "query", async (t: string, p?: unknown[]) => {
    // Max alerte réel : sans lui, un curseur 42 serait plafonné à 0.
    if (String(t).includes("MAX(id)") && String(t).includes("FROM alert")) return { rows: [{ m: "100" }], rowCount: 1 };
    // La requête d'alertes est paramétrée [curseur, limite] : on lâche dès
    // qu'elle part, sans attendre d'horloge.
    if (Array.isArray(p) && p.length === 2 && p[1] === 100) alerte.resolve(p);
    return { rows: [], rowCount: 0 };
  });
  const app = Fastify();
  await app.register(streamRoute);
  await app.listen({ port: 0, host: "127.0.0.1" });
  const a = app.server.address() as { port: number };
  const ctrl = new AbortController();
  try {
    const res = await fetch(`http://127.0.0.1:${a.port}/stream?sinceAlertId=5`, {
      headers: { "last-event-id": "alert-42" }, signal: ctrl.signal,
    });
    // Le tick de polling (3 s) part l'alerte ; le test attend son appel réel.
    const p = await alerte.promise;
    assert.equal(Number(p[0]), 42, `curseur d'alerte attendu 42, vu ${p[0]}`);
    assert.equal(res.status, 200);
  } finally {
    ctrl.abort();
    await app.close();
  }
});
