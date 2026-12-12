/**
 * Détection incrémentale — le chaînon qui manquait entre collecte et alerte.
 *
 * Principe : un curseur par nature (événement, indicateur), avancé par lots
 * bornés. Les insertions d'alertes sont idempotentes (`ON CONFLICT DO NOTHING`
 * dans le moteur), donc rejouer un lot ne coûte que du temps, jamais de
 * doublon.
 *
 * État persistant : les curseurs vivent dans `source.cursor` (ligne
 * synthétique `radar-detection`), donc survivent aux redémarrages. Les
 * événements déjà évalués sans alerte sont mémorisés dans `lateEvaluated`
 * pour ne pas être réévalués à chaque passage (borne des non-matchants).
 */
import { query } from "../db.js";
import { evaluateEvent, evaluateIndicator, loadCorroborationContext, loadDetectionConfig } from "./engine.js";

const DEFAULT_EVENT_LIMIT = Number(process.env.RADAR_DETECT_EVENT_LIMIT ?? 500);
const DEFAULT_INDICATOR_LIMIT = Number(process.env.RADAR_DETECT_INDICATOR_LIMIT ?? 1000);
const DEFAULT_CATCH_UP = Number(process.env.RADAR_DETECT_CATCH_UP ?? 500);
const LATE_WINDOW_DAYS = Number(process.env.RADAR_DETECT_LATE_DAYS ?? 7);
const LATE_LIMIT = Number(process.env.RADAR_DETECT_LATE_LIMIT ?? 200);
/** Plafond de la mémoire des non-matchants : au-delà, les plus anciens sortent.
 *  Sans plafond, la ligne d'état grossirait indéfiniment dans `source.cursor`. */
const LATE_REMEMBERED = Number(process.env.RADAR_DETECT_LATE_REMEMBER ?? 5000);

export type DetectionPass = {
	events: number;
	indicators: number;
	late: number;
	alerts: number;
	errors: number;
	lastEventId: number;
	lastIndicatorId: number;
};

/** Journalise l'échec d'un élément sans interrompre la passe : même format
 *  JSON que decision-log.ts, avec l'id de l'élément fautif. */
function logEvaluationError(kind: "event" | "indicator", id: number, err: unknown): void {
	console.warn(
		JSON.stringify({
			detect: kind === "event" ? "event_evaluation_failed" : "indicator_evaluation_failed",
			[`${kind}Id`]: id,
			error: err instanceof Error ? err.message : String(err),
		}),
	);
}

let eventCursor: number | null = null;
let indicatorCursor: number | null = null;
let lateEvaluated: Set<number> = new Set();

const STATE_SOURCE_ID = "radar-detection";

export function resetDetectionCursors(): void {
	eventCursor = null;
	indicatorCursor = null;
	lateEvaluated = new Set();
}

async function maxId(table: "event" | "indicator"): Promise<number> {
	const r = await query<{ m: string }>(`SELECT COALESCE(MAX(id),0)::text AS m FROM ${table}`);
	return Number(r.rows[0]?.m ?? 0);
}

async function ensureStateRow(): Promise<void> {
	await query(
		`INSERT INTO source (id, name, family, url, cursor) VALUES ($1,$2,$3,$4,'{}'::jsonb)
		  ON CONFLICT (id) DO NOTHING`,
		[STATE_SOURCE_ID, "Radar detection cursor", "cti", "internal://detection"],
	);
}

async function loadState(): Promise<void> {
	await ensureStateRow();
	const r = await query<{ cursor: unknown }>("SELECT cursor FROM source WHERE id=$1", [STATE_SOURCE_ID]);
	const c = (r.rows[0]?.cursor ?? {}) as Record<string, unknown>;
	if (typeof c.eventCursor === "number") eventCursor = c.eventCursor;
	if (typeof c.indicatorCursor === "number") indicatorCursor = c.indicatorCursor;
	if (Array.isArray(c.lateEvaluated)) lateEvaluated = new Set(c.lateEvaluated.map(Number));
}

async function saveState(): Promise<void> {
	await query(
		"UPDATE source SET cursor=$1, last_ok_at=now() WHERE id=$2",
		[JSON.stringify({ eventCursor, indicatorCursor, lateEvaluated: [...lateEvaluated] }), STATE_SOURCE_ID],
	);
}

export async function runDetectionPass(opts?: {
	eventLimit?: number;
	indicatorLimit?: number;
	catchUp?: number;
	lateLimit?: number;
}): Promise<DetectionPass> {
	const eventLimit = opts?.eventLimit ?? DEFAULT_EVENT_LIMIT;
	const indicatorLimit = opts?.indicatorLimit ?? DEFAULT_INDICATOR_LIMIT;
	const catchUp = opts?.catchUp ?? DEFAULT_CATCH_UP;
	const lateLimit = opts?.lateLimit ?? LATE_LIMIT;

	if (eventCursor === null || indicatorCursor === null) await loadState();
	if (eventCursor === null) eventCursor = Math.max(0, (await maxId("event")) - catchUp);
	if (indicatorCursor === null) indicatorCursor = Math.max(0, (await maxId("indicator")) - catchUp);

	const corroboration = await loadCorroborationContext();
	const detectionConfig = await loadDetectionConfig();
	let alerts = 0;
	let errors = 0;

	const fresh = await query<{ id: number }>(
		"SELECT id FROM event WHERE id > $1 ORDER BY id LIMIT $2",
		[eventCursor, eventLimit],
	);
	for (const row of fresh.rows) {
		const id = Number(row.id);
		// Isolation par événement : un élément empoisonné est journalisé puis
		// sauté — le curseur avance quand même, les suivants sont traités.
		try {
			alerts += await evaluateEvent(id, { corroboration, rules: detectionConfig.rules, ruleThresholds: detectionConfig.ruleThresholds });
		} catch (err) {
			errors++;
			logEvaluationError("event", id, err);
		}
		eventCursor = Math.max(eventCursor ?? 0, id);
	}

	const freshIndicators = await query<{ id: number }>(
		"SELECT id FROM indicator WHERE id > $1 ORDER BY id LIMIT $2",
		[indicatorCursor, indicatorLimit],
	);
	for (const row of freshIndicators.rows) {
		const id = Number(row.id);
		try {
			alerts += await evaluateIndicator(id, detectionConfig.rules);
		} catch (err) {
			errors++;
			logEvaluationError("indicator", id, err);
		}
		indicatorCursor = Math.max(indicatorCursor ?? 0, id);
	}

	let late = 0;
	if (lateLimit > 0) {
		const pending = await query<{ id: number }>(
			`SELECT e.id
			   FROM event e
			  WHERE e.org_id IS NOT NULL
			    AND COALESCE(e.observed_at, e.collected_at) >= now() - ($1::int * interval '1 day')
			    AND NOT EXISTS (SELECT 1 FROM alert a WHERE a.event_id = e.id)
			  ORDER BY e.id DESC
			  LIMIT $2`,
			[LATE_WINDOW_DAYS, lateLimit],
		);
		for (const row of pending.rows) {
			const id = Number(row.id);
			if (lateEvaluated.has(id)) continue;
			late++;
			try {
				alerts += await evaluateEvent(id, { corroboration, rules: detectionConfig.rules, ruleThresholds: detectionConfig.ruleThresholds });
			} catch (err) {
				errors++;
				logEvaluationError("event", id, err);
			}
			// Mémorisé même en échec : un élément empoisonné ne doit pas
			// être réévalué (ni faire échouer) à chaque passe.
			lateEvaluated.add(id);
			// Set conserve l'ordre d'insertion : on oublie les plus anciens.
			while (lateEvaluated.size > LATE_REMEMBERED) {
				const oldest = lateEvaluated.values().next();
				if (oldest.done) break;
				lateEvaluated.delete(oldest.value);
			}
		}
	}

	await saveState();

	return {
		events: fresh.rows.length,
		indicators: freshIndicators.rows.length,
		late,
		alerts,
		errors,
		lastEventId: eventCursor ?? 0,
		lastIndicatorId: indicatorCursor ?? 0,
	};
}