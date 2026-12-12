/**
 * Régression : une erreur DB après `reply.hijack()` laissait le socket SSE
 * ouvert et le compteur de clients incrémenté jusqu'à la déconnexion du pair,
 * jusqu'à épuiser `STREAM_MAX_CLIENTS`. On simule la panne de la requête
 * `MAX(id)` sur une connexion fraîche (sans `sinceId`) et on vérifie que la
 * réponse se termine et que le budget est rendu.
 */
import assert from "node:assert/strict";
import { mock, test } from "node:test";

process.env.NODE_ENV = "test";
process.env.DATABASE_URL ??= "postgres://radar:radar@127.0.0.1:1/radar";
// Un seul client autorisé : une 2e connexion acceptée prouve que le compteur
// est revenu à 0 après l'échec.
process.env.STREAM_MAX_CLIENTS = "1";

// Import différé obligatoire : db.ts lit DATABASE_URL au chargement du module
// (voir test/presse-locale.test.ts).
const { pool } = await import("../src/db.js");
const { default: streamRoute } = await import("../src/routes/stream.js");
const { default: Fastify } = await import("fastify");

test("erreur DB après hijack : réponse terminée et compteur libéré", { timeout: 5000 }, async () => {
	let panneArmee = true;
	// `pool.query` est surchargé : la doublure ne couvre qu'une signature.
	const doublure = (async (text: string) => {
		if (panneArmee && text.includes("FROM event") && text.startsWith("SELECT COALESCE(MAX(id)")) {
			panneArmee = false;
			throw new Error("panne DB simulée");
		}
		return { rows: [], rowCount: 0 };
	}) as unknown as typeof pool.query;
	const panne = mock.method(pool, "query", doublure);

	const app = Fastify({ logger: false, forceCloseConnections: true });
	await app.register(streamRoute);
	await app.listen({ port: 0, host: "127.0.0.1" });
	const adresse = app.server.address();
	assert.ok(adresse && typeof adresse === "object");
	const url = `http://127.0.0.1:${adresse.port}/stream`;

	try {
		// Connexion fraîche (sans sinceId) : la requête MAX(id) échoue après
		// hijack. Sans cleanup, res.text() ne se résout jamais (timeout du test).
		const res = await fetch(url);
		assert.equal(res.status, 200);
		const texte = await res.text();
		assert.match(texte, /: connected/);

		// Compteur revenu à 0 : avec MAX_CLIENTS=1, une 2e connexion passe.
		const second = new AbortController();
		try {
			const res2 = await fetch(url, { signal: second.signal });
			assert.equal(res2.status, 200, "compteur SSE non libéré après l'erreur DB");
		} finally {
			second.abort();
		}
	} finally {
		panne.mock.restore();
		await app.close();
	}
});
