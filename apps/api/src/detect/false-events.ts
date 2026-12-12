/**
 * Detection of false events in the Nouvelle-Aquitaine feed.
 *
 * An event is false when it carries no cyber signal in its own text and has no
 * Nouvelle-Aquitaine anchor (no attached organisation, no regional flag). Such
 * rows are noise in the regional feed: generic press, agenda items, or victim
 * names scraped from external claim sites. They are kept in `event` for audit,
 * but they never reach the alert engine again.
 *
 * The relevance engine is the same one the collectors use at admission time;
 * no network call, no paid service, and no victim personal data is stored here.
 */
import {
  evaluatePertinence,
  type RelevanceConfig,
} from "../collectors/pertinence.js";
import { query, ingestQuery, withIngestTransaction } from "../db.js";
import { recordDetectionDecision } from "./decision-log.js";

export const FALSE_REASON = "irrelevant_without_na_signal";

export type FalseEventInput = {
  id?: unknown;
  title?: unknown;
  summary?: unknown;
  org_id?: unknown;
  regional?: unknown;
};

export type FalseEventVerdict = {
  isFalse: boolean;
  reason: string | null;
  score: number;
};

/** Pure classification; safe to call over the whole event table. */
export function detectFalseEvent(
  event: FalseEventInput,
  opts: { config?: RelevanceConfig } = {}
): FalseEventVerdict {
  const hasNaSignal =
    event.org_id != null ||
    event.regional === true ||
    event.regional === "t" ||
    event.regional === "true";
  const relevance = evaluatePertinence(
    {
      title: String(event.title ?? ""),
      summary: event.summary == null ? null : String(event.summary),
    },
    { config: opts.config }
  );
  if (hasNaSignal || relevance.relevant) {
    return { isFalse: false, reason: null, score: relevance.score };
  }
  return { isFalse: true, reason: FALSE_REASON, score: relevance.score };
}

type TxRunner = (text: string, params?: unknown[]) => Promise<{ rowCount: number | null }>;

async function closeAlertsWith(
  run: TxRunner,
  eventIds: number[],
  reason: string
): Promise<number> {
  if (eventIds.length === 0) return 0;
  const res = await run(
    `UPDATE alert
        SET status = 'resolved',
            evidence = COALESCE(evidence, '{}'::jsonb) ||
                       jsonb_build_object('false_event',
                         jsonb_build_object('reason', $2::text, 'at', now())),
            updated_at = now()
      WHERE event_id = ANY($1::bigint[]) AND status <> 'resolved'`,
    [eventIds, reason]
  );
  return res.rowCount ?? 0;
}

/**
 * Persists a detection once; the primary key makes repeated passes harmless.
 * The INSERT and the alert closure share one transaction: a failed closure
 * rolls the INSERT back, so the NOT EXISTS sweeps can retry instead of
 * leaving an orphaned false_event whose alerts stay open forever.
 */
export async function recordFalseEvent(
  eventId: number,
  verdict: FalseEventVerdict
): Promise<boolean> {
  if (!verdict.isFalse || !verdict.reason) return false;
  const reason = verdict.reason;
  return withIngestTransaction(async (client) => {
    const run: TxRunner = (text, params) => client.query(text, params);
    const res = await run(
      `INSERT INTO false_event (event_id, reason, relevance_score)
       VALUES ($1, $2, $3)
       ON CONFLICT (event_id) DO NOTHING`,
      [eventId, reason, verdict.score]
    );
    await closeAlertsWith(run, [eventId], reason);
    return (res.rowCount ?? 0) > 0;
  });
}

/** Retires alerts opened before the event was recognised as false. */
export async function closeAlertsForFalseEvents(
  eventIds: number[],
  reason: string
): Promise<number> {
  return closeAlertsWith((text, params) => ingestQuery(text, params), eventIds, reason);
}

type FalseDetection = { id: number; verdict: FalseEventVerdict };

/** Writes one batch once; the primary key makes repeated passes harmless. */
async function persistFalseDetections(
  detections: FalseDetection[]
): Promise<number> {
  if (detections.length === 0) return 0;
  return withIngestTransaction(async (client) => {
    const run: TxRunner = (text, params) => client.query(text, params);
    await run(
      `INSERT INTO false_event (event_id, reason, relevance_score)
       SELECT * FROM unnest($1::bigint[], $2::text[], $3::integer[])
       ON CONFLICT (event_id) DO NOTHING`,
      [
        detections.map((d) => d.id),
        detections.map((d) => d.verdict.reason),
        detections.map((d) => d.verdict.score),
      ]
    );
    return closeAlertsWith(run, detections.map((d) => d.id), FALSE_REASON);
  });
}

/**
 * Used by `evaluateEvent`. A human-promoted claim (`force`) keeps its alert:
 * an analyst decision outranks the automatic false-event gate.
 */
export async function discardIfFalse(
  event: FalseEventInput,
  opts: { force?: boolean; config?: RelevanceConfig } = {}
): Promise<boolean> {
  const verdict = detectFalseEvent(event, { config: opts.config });
  if (!verdict.isFalse || opts.force) return false;
  await recordDetectionDecision({
    stage: "false_event",
    reason: verdict.reason ?? FALSE_REASON,
    verdict: "refuse",
    ...(event.id == null ? {} : { eventId: Number(event.id) }),
    score: verdict.score,
  });
  if (event.id == null) return true;
  await recordFalseEvent(Number(event.id), verdict);
  return true;
}

/**
 * Records decisions for events that never reached the alert engine — for
 * example an event whose organisation link was removed after admission.
 * Bounded by `after`/`limit` so a detection pass stays cheap; the caller owns
 * the cursor. Only false events are written, and old decisions are kept.
 */
export async function sweepUnrecordedFalseEvents(opts: {
  after?: number;
  limit?: number;
} = {}): Promise<{ scanned: number; recorded: number; alertsClosed: number; lastId: number }> {
  const after = opts.after != null && Number.isFinite(opts.after) ? opts.after : 0;
  const limit = Math.max(
    1,
    Math.min(20000, Math.floor(opts.limit != null && Number.isFinite(opts.limit) ? opts.limit : 500))
  );
  const rows = await query<FalseEventInput & { id: number }>(
    `SELECT e.id, e.title, e.summary, e.org_id, e.regional
       FROM event e
      WHERE e.id > $1
        AND e.org_id IS NULL
        AND e.regional = false
        AND NOT EXISTS (SELECT 1 FROM false_event f WHERE f.event_id = e.id)
      ORDER BY e.id
      LIMIT $2`,
    [after, limit]
  );
  const detections = rows.rows
    .map((event) => ({ id: Number(event.id), verdict: detectFalseEvent(event) }))
    .filter((d) => d.verdict.isFalse && d.verdict.reason);
  const alertsClosed = await persistFalseDetections(detections);
  return {
    scanned: rows.rows.length,
    recorded: detections.length,
    alertsClosed,
    lastId: rows.rows.length > 0 ? Number(rows.rows[rows.rows.length - 1].id) : after,
  };
}

/**
 * Checks the newest unrecorded events first. The ascending cursor can spend
 * many passes on an old backlog while a fresh false event stays unrecorded.
 */
export async function sweepRecentFalseEvents(opts: {
  limit?: number;
  before?: number;
} = {}): Promise<{ scanned: number; recorded: number; alertsClosed: number }> {
  const limit = Math.max(
    1,
    Math.min(20000, Math.floor(opts.limit != null && Number.isFinite(opts.limit) ? opts.limit : 500))
  );
  const before =
    opts.before != null && Number.isFinite(opts.before) ? opts.before : Number.MAX_SAFE_INTEGER;
  const rows = await query<FalseEventInput & { id: number }>(
    `SELECT e.id, e.title, e.summary, e.org_id, e.regional
       FROM event e
      WHERE e.id <= $2
        AND e.org_id IS NULL
        AND e.regional = false
        AND NOT EXISTS (SELECT 1 FROM false_event f WHERE f.event_id = e.id)
      ORDER BY e.id DESC
      LIMIT $1`,
    [limit, before]
  );
  const detections = rows.rows
    .map((event) => ({ id: Number(event.id), verdict: detectFalseEvent(event) }))
    .filter((d) => d.verdict.isFalse && d.verdict.reason);
  const alertsClosed = await persistFalseDetections(detections);
  return { scanned: rows.rows.length, recorded: detections.length, alertsClosed };
}

