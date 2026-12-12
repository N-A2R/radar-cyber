/**
 * Poison central — un événement qui fait lever `evaluateEvent` au milieu
 * d'une passe incrémentale ne doit bloquer ni les événements suivants ni
 * l'avancement du curseur.
 *
 * Le poison est injecté en base (trigger sur l'INSERT d'alerte du seul
 * événement empoisonné) : `evaluateEvent` lève réellement, sans mock et
 * sans modification du code de production. Trois organisations distinctes
 * et trois titres très différents écartent le regroupement cross-flow.
 *
 * Isolation comme dans pipeline-etage0.test.ts : enregistrements jetables
 * préfixés TAG, supprimés dans un `after`, règles retirées, caches rechargés.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { query, closePools } from "../src/db.js";
import { loadRules } from "../src/detect/engine.js";
import { resetDetectionCursors, runDetectionPass } from "../src/detect/incremental.js";
import { supprimerEvenementsArchivees } from "./helpers/archive-delete.js";

const TAG = `poison${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
let seq = 0;
const next = () => `${TAG}-${++seq}`;
// Identifiants SQL sûrs : TAG ne contient que [a-z0-9].
const FN = `poison_fn_${TAG}`;
const TRG = `poison_trg_${TAG}`;

const created = { events: [] as number[], orgs: [] as number[], rules: [] as string[] };

async function sourceId(): Promise<string> {
	const r = await query<{ id: string }>("SELECT id FROM source ORDER BY id LIMIT 1");
	return r.rows[0].id;
}

async function makeOrg(): Promise<number> {
	const slug = next();
	const r = await query<{ id: number }>(
		`INSERT INTO org (name, slug, kind, city, dept, status)
		 VALUES ($1, $2, 'entreprise', 'Bordeaux', '33', 'confirme') RETURNING id`,
		[`Org ${slug}`, slug],
	);
	const id = Number(r.rows[0].id);
	created.orgs.push(id);
	return id;
}

async function makeEvent(orgId: number, title: string): Promise<number> {
	const r = await query<{ id: number }>(
		`INSERT INTO event (dedup_key, family, assertion_type, title, severity, confidence, source_id, geo_type, org_id, source_url, evidence)
		 VALUES ($1, 'ransomware', 'confirmed_incident', $2, 4, 'A1', $3, 'entity_location', $4, 'https://example.invalid/event', '{"run_id":"1","tlp":"CLEAR"}'::jsonb) RETURNING id`,
		[next(), title, await sourceId(), orgId],
	);
	const id = Number(r.rows[0].id);
	created.events.push(id);
	return id;
}

async function makeRule(): Promise<string> {
	const id = next();
	await query(
		`INSERT INTO detection_rule (id, name, severity, enabled, match, action)
		 VALUES ($1, $2, 4, true, $3::jsonb, 'alert')`,
		[id, `Règle ${id}`, JSON.stringify({ family: "ransomware", org_kind: "entreprise", keywords: { any: [TAG] } })],
	);
	created.rules.push(id);
	await loadRules(true);
	return id;
}

async function dropPoison(): Promise<void> {
	await query(`DROP TRIGGER IF EXISTS ${TRG} ON alert`).catch(() => {});
	await query(`DROP FUNCTION IF EXISTS ${FN}()`).catch(() => {});
}

after(async () => {
	await dropPoison();
	if (created.events.length) {
		await query("DELETE FROM alert WHERE event_id = ANY($1::int[])", [created.events]);
		await supprimerEvenementsArchivees("id = ANY($1::int[])", [created.events]);
	}
	if (created.rules.length) await query("DELETE FROM detection_rule WHERE id = ANY($1::text[])", [created.rules]);
	if (created.orgs.length) await query("DELETE FROM org WHERE id = ANY($1::int[])", [created.orgs]);
	await loadRules(true);
	resetDetectionCursors();
	await closePools();
});

test("un événement empoisonné au milieu ne bloque ni les suivants ni le curseur", async () => {
	const ruleId = await makeRule();
	// Ordre d'insertion = ordre de la passe : avant, poison, après.
	const beforeId = await makeEvent(await makeOrg(), `Rançongiciel ${TAG} alpha`);
	const poisonId = await makeEvent(await makeOrg(), `Extorsion ${TAG} bravo abandonnée en mer`);
	const afterId = await makeEvent(await makeOrg(), `Intrusion réseau ${TAG} charlie vue par un hébergeur`);
	assert.ok(beforeId < poisonId && poisonId < afterId, "ids strictement croissants");

	// Le poison fait lever l'INSERT d'alerte, donc evaluateEvent(poisonId).
	await query(
		`CREATE FUNCTION ${FN}() RETURNS trigger LANGUAGE plpgsql AS $fn$
		 BEGIN RAISE EXCEPTION 'poison de test %', NEW.event_id; END $fn$`,
	);
	await query(
		`CREATE TRIGGER ${TRG} BEFORE INSERT ON alert FOR EACH ROW
		   WHEN (NEW.event_id = ${poisonId}) EXECUTE FUNCTION ${FN}()`,
	);

	try {
		resetDetectionCursors();
		// Comportement attendu : la passe ne rejette pas.
		const pass = await runDetectionPass({ catchUp: 50, lateLimit: 0 });

		const alertsFor = async (eventId: number) => {
			const r = await query<{ id: number }>(
				"SELECT id FROM alert WHERE event_id = $1 AND rule_id = $2",
				[eventId, ruleId],
			);
			return r.rows.length;
		};
		assert.equal(await alertsFor(beforeId), 1, "l'événement avant le poison doit alerter");
		assert.equal(await alertsFor(poisonId), 0, "le poison ne doit pas produire d'alerte");
		assert.equal(await alertsFor(afterId), 1, "l'événement après le poison doit être évalué et alerter");

		assert.ok(pass.lastEventId >= afterId, `curseur rapporté ${pass.lastEventId} doit couvrir l'après-poison ${afterId}`);
		const state = await query<{ cursor: { eventCursor?: unknown } }>(
			"SELECT cursor FROM source WHERE id = 'radar-detection'",
		);
		const persisted = Number(state.rows[0]?.cursor?.eventCursor);
		assert.ok(persisted >= afterId, `curseur persisté ${persisted} doit couvrir l'après-poison ${afterId}`);
	} finally {
		await dropPoison();
	}
});
