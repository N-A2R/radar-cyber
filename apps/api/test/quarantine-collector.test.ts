/**
 * Régression : une date `discovered` présente mais invalide dans un élément
 * ransomware.live doit ignorer cet élément (sans ancienneté fabriquée ni
 * `claimedAt` invalide) et laisser le lot continuer. Avant le correctif,
 * `new Date(v.discovered).toISOString()` levait sur « pas-une-date » et
 * avortait tout le lot. Aucune DB ni réseau réels : `pool.query` et
 * `globalThis.fetch` sont doublés (voir stream-db-error.test.ts).
 */
import assert from "node:assert/strict";
import { mock, test } from "node:test";

process.env.NODE_ENV = "test";
process.env.DATABASE_URL ??= "postgres://radar:radar@127.0.0.1:1/radar";

// Import différé obligatoire : db.ts lit DATABASE_URL au chargement du module
// (voir test/stream-db-error.test.ts).
const { pool } = await import("../src/db.js");
const { runQuarantineCollector } = await import("../src/collectors/quarantine.collector.js");

test("ransomware.live : discovered invalide ignoré, le lot continue", { timeout: 15000 }, async () => {
	const victime1 = {
		url: "https://victime-1.test/post",
		group: "groupe-test",
		domain: "victime1.example",
		discovered: "2026-12-01T10:00:00Z",
	};
	const victimeEmpoisonnee = {
		url: "https://victime-2.test/post",
		group: "groupe-test",
		domain: "victime2.example",
		discovered: "pas-une-date",
	};
	const victime3 = {
		url: "https://victime-3.test/post",
		group: "groupe-test",
		domain: "victime3.example",
		discovered: "2026-12-03T12:30:00Z",
	};

	// `pool.query` est surchargé : la doublure ne couvre qu'une signature.
	// Les INSERT quarantine_raw sont capturés ; tout le reste (curseurs)
	// répond « aucune ligne », ce qui lance la source A et le backfill B.
	const inserts: Array<{ text: string; params: unknown[] }> = [];
	const doublure = (async (text: string, params?: unknown[]) => {
		if (text.includes("INSERT INTO quarantine_raw")) {
			inserts.push({ text, params: params ?? [] });
			return { rows: [], rowCount: 1 };
		}
		return { rows: [], rowCount: 0 };
	}) as unknown as typeof pool.query;
	const panne = mock.method(pool, "query", doublure);

	const fetchOriginal = globalThis.fetch;
	globalThis.fetch = (async (input: string | URL | Request) => {
		const url = String(input);
		// Source B (backfill ransomwatch) : lot vide, aucun INSERT parasite.
		const payload = url.includes("ransomware.live") ? [victime1, victimeEmpoisonnee, victime3] : [];
		return new Response(JSON.stringify(payload), {
			status: 200,
			headers: { "content-type": "application/json" },
		});
	}) as typeof fetch;

	const logs: string[] = [];
	try {
		await runQuarantineCollector((msg) => logs.push(msg));
	} finally {
		panne.mock.restore();
		globalThis.fetch = fetchOriginal;
	}

	// Exactement les deux victimes valides sont insérées, dans l'ordre ;
	// l'élément empoisonné n'atteint jamais la base et n'avorte pas le lot.
	assert.equal(inserts.length, 2, `INSERT capturés : ${JSON.stringify(inserts.map((i) => i.params))}`);
	assert.deepEqual(
		inserts.map((i) => i.params[0]),
		[victime1.url, victime3.url],
	);
	assert.ok(
		!inserts.some((i) => JSON.stringify(i.params).includes("victime-2.test")),
		"la victime à discovered invalide a été insérée",
	);
	// $4 = claimed_at : ISO valide issu de `discovered` pour les deux INSERT.
	assert.equal(inserts[0].params[3], new Date(victime1.discovered).toISOString());
	assert.equal(inserts[1].params[3], new Date(victime3.discovered).toISOString());

	assert.ok(
		logs.includes("ransomware.live: 2 inséré(s), 1 ignoré(s)"),
		`log attendu absent, reçu : ${JSON.stringify(logs)}`,
	);
});
