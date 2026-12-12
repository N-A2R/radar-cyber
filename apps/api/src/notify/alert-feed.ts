/**
 * Lecture des nouvelles alertes pour le flux temps réel.
 *
 * Extrait de la route SSE pour être testable sans connexion : la route ne fait
 * que mettre en forme, la sélection et la rédaction vivent ici.
 *
 * Même règle de confidentialité que le canal d'événements : une alerte assise
 * sur un événement non public n'est pas poussée. Le titre d'une alerte peut
 * contenir un indicateur restreint ou le nom d'une organisation victime.
 */
import { query } from "../db.js";
import { badRequest } from "../errors.js";
import { evenementPublicSql } from "../security/tlp.js";

export type LiveAlert = {
	id: number;
	rule_id: string;
	title: string;
	severity: number;
	status: string;
	event_id: number | null;
	indicator_id: number | null;
	org_id: number | null;
	scope: string | null;
	created_at: string;
};

export type LiveAlertBatch = {
	alerts: LiveAlert[];
	/**
	 * Curseur à reprendre au poll suivant. Le client doit converger vers le
	 * maximum réel même si ses alertes sont filtrées TLP (cf. tlp.ts) : quand
	 * le batch n'est pas plein, toutes les alertes publiques du snapshot ont
	 * été retournées, donc le curseur peut sauter au max réel (y compris les
	 * filtrées au-delà de la dernière publique). Batch plein : curseur =
	 * dernière alerte retournée, pour ne sauter aucune publique en attente.
	 */
	cursor: number;
};

/**
 * Alertes d'identifiant strictement supérieur à `sinceId`, les plus anciennes
 * d'abord, plus le curseur de reprise dans la même requête bornée (même
 * snapshot) : le max ignoré par le filtre TLP ne peut pas faire diverger un
 * curseur calculé en deux requêtes.
 */
export async function selectNewAlertsWithCursor(
	sinceId: number,
	limit = 100,
): Promise<LiveAlertBatch> {
	if (!Number.isSafeInteger(sinceId) || sinceId < 0) {
		throw badRequest("sinceId doit être un entier positif");
	}
	const borne = Number.isFinite(limit) ? Math.min(1000, Math.max(1, Math.trunc(limit))) : 100;
	const r = await query<LiveAlert & { max_all: string; returned: number }>(
		`WITH publics AS (
		     SELECT a.id, a.rule_id, a.title, a.severity, a.status, a.event_id,
		            a.indicator_id, a.org_id, a.scope, a.created_at
		       FROM alert a
		       LEFT JOIN event e ON e.id = a.event_id
		      WHERE a.id > $1
		        AND ${evenementPublicSql("e")}
		      ORDER BY a.id
		      LIMIT $2
		 ),
		 stats AS (
		     SELECT COALESCE(MAX(a.id), $1)::text AS max_all,
		            (SELECT COUNT(*)::int FROM publics) AS returned
		       FROM alert a
		      WHERE a.id > $1
		 )
		 SELECT p.id, p.rule_id, p.title, p.severity, p.status, p.event_id,
		        p.indicator_id, p.org_id, p.scope, p.created_at,
		        s.max_all, s.returned
		   FROM stats s
		   LEFT JOIN publics p ON TRUE
		  ORDER BY p.id`,
		[sinceId, borne],
	);
	const alerts = r.rows
		.filter((alert) => alert.id !== null && alert.id !== undefined)
		.map((alert) => ({
			id: Number(alert.id),
			rule_id: alert.rule_id,
			title: alert.title,
			severity: Number(alert.severity),
			status: alert.status,
			event_id: alert.event_id === null ? null : Number(alert.event_id),
			indicator_id: alert.indicator_id === null ? null : Number(alert.indicator_id),
			org_id: alert.org_id === null ? null : Number(alert.org_id),
			scope: alert.scope,
			created_at: new Date(alert.created_at).toISOString(),
		}));
	const maxAll = Number(r.rows[0]?.max_all ?? sinceId);
	const returned = Number(r.rows[0]?.returned ?? alerts.length);
	const cursor =
		returned >= borne && alerts.length > 0
			? alerts[alerts.length - 1]!.id
			: Math.max(sinceId, maxAll);
	return { alerts, cursor };
}

/** Alertes d'identifiant strictement supérieur à `sinceId`, les plus anciennes d'abord. */
export async function selectNewAlerts(sinceId: number, limit = 100): Promise<LiveAlert[]> {
	return (await selectNewAlertsWithCursor(sinceId, limit)).alerts;
}

/** Point de départ d'un client qui se connecte sans identifiant de reprise. */
export async function latestAlertId(): Promise<number> {
	const r = await query<{ m: string }>("SELECT COALESCE(MAX(id),0)::text AS m FROM alert");
	return Number(r.rows[0]?.m ?? 0);
}
