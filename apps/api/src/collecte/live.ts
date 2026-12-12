/**
 * Continuous collection stream for opted-in Nouvelle-Aquitaine sources.
 *
 * The general cycle loads a very large gazetteer and polls every 60 seconds.
 * A live source needs a much shorter publication-to-record delay, so this loop
 * uses a lightweight path: resilient HTTP fetch, feed parsing, relevance and
 * admission checks, then a direct event insert. The database trigger installed
 * in migrate-063 records the delay between the feed publication timestamp and
 * the write, so the published number is measured at insert time.
 *
 * Only Nouvelle-Aquitaine sources are eligible: region or department. Sources
 * outside the region are ignored even if mistakenly flagged live.
 */
import { createHash } from "node:crypto";
import { ingestQuery, query } from "../db.js";
import { admitEvent } from "../contract/admit.js";
import { isFamily } from "../collectors/classify.js";
import { parseObservedAt } from "../collectors/dates.js";
import { fetchResilient } from "../collectors/http.js";
import { languageVerdict } from "../collectors/filter.js";
import { parseNarrativeItems } from "../collectors/generic.js";
import { evaluatePertinence, invalidateRelevanceConfig, loadRelevanceConfig } from "../collectors/pertinence.js";
import { closeRun, openRun, withRunId } from "./runs.js";
import { porteeRegionale } from "../match/territorial.js";

export const NA_DEPARTMENTS: readonly string[] = ["16", "17", "19", "23", "24", "33", "40", "47", "64", "79", "86", "87"];
export const DEFAULT_LIVE_INTERVAL_MS = 15_000;
const TITLE_FIELDS = ["title", "name", "headline", "description", "summary"];
const LINK_FIELDS = ["link", "url", "guid", "permalink", "href"];
const DATE_FIELDS = ["pubDate", "date", "published", "updated", "timestamp", "created"];
const SUMMARY_FIELDS = ["description", "summary", "content", "excerpt", "body"];
const CONCURRENCY = 4;
/** Prochaine échéance de polling par source (epoch ms), mémoire du processus. */
const nextDueAt = new Map<string, number>();

/**
 * Sources échues à `now` : jamais tentées, ou échéance atteinte. Les entrées
 * des sources disparues du catalogue sont purgées au passage.
 *
 * Chaque source retenue est réservée dès la sélection
 * (`nextDueAt = now + intervalMs`) : un second appel concurrent ne peut donc
 * pas la ressortir avant la fin de la tentative en cours.
 */
export function selectDueLiveSources(sources: readonly LiveSource[], now: number = Date.now()): LiveSource[] {
  const known = new Set(sources.map((source) => source.id));
  for (const id of nextDueAt.keys()) {
    if (!known.has(id)) nextDueAt.delete(id);
  }
  const due = sources.filter((source) => (nextDueAt.get(source.id) ?? 0) <= now);
  for (const source of due) {
    const intervalMs = Number.isFinite(source.intervalMs) && source.intervalMs > 0 ? source.intervalMs : DEFAULT_LIVE_INTERVAL_MS;
    nextDueAt.set(source.id, now + intervalMs);
  }
  return due;
}

/**
 * À appeler après chaque tentative (succès, 304 ou échec). Ne fait que
 * rafraîchir : la prochaine échéance a déjà été réservée à la sélection, elle
 * n'est donc pas repoussée depuis la fin de la tentative. Hors sélection,
 * elle est fixée à `now + intervalMs`.
 */
export function markLiveSourceAttempted(source: LiveSource, now: number = Date.now()): void {
  if (!nextDueAt.has(source.id)) {
    const intervalMs = Number.isFinite(source.intervalMs) && source.intervalMs > 0 ? source.intervalMs : DEFAULT_LIVE_INTERVAL_MS;
    nextDueAt.set(source.id, now + intervalMs);
  }
}

export type LiveSource = {
  id: string;
  name: string;
  url: string;
  format: string;
  parser: Record<string, unknown>;
  family: string;
  relevance: string;
  intervalMs: number;
};
export type LiveCycle = { sourceIds: string[]; sources: number; items: number; inserted: number };

/** Borne haute du tick live : 60 s, alignée sur TICK_MS / ALERT_FATIGUE_MS (server.ts). */
export const MAX_LIVE_INTERVAL_MS = 60_000;

export function liveTickMs(): number {
  const configured = Number(process.env.RADAR_LIVE_TICK_MS ?? DEFAULT_LIVE_INTERVAL_MS);
  if (!Number.isFinite(configured) || configured < 1000) return DEFAULT_LIVE_INTERVAL_MS;
  return Math.min(configured, MAX_LIVE_INTERVAL_MS);
}

/** Eligible sources, read from the catalogue on every cycle (no stale cache). */
export async function listLiveSources(): Promise<LiveSource[]> {
  const { rows } = await query<{
    id: string; name: string; url: string; format: string; parser: Record<string, unknown> | null;
    family: string; relevance: string; interval_ms: number;
  }>(
    `SELECT id, name, url, format, parser, family, relevance, GREATEST(1000, live_interval_ms) AS interval_ms
       FROM source
      WHERE enabled AND live AND (pret_a_collecter IS NULL OR pret_a_collecter IS TRUE)
        AND (lower(coalesce(region, '')) = 'nouvelle-aquitaine' OR department = ANY($1::text[]))
      ORDER BY id`,
    [[...NA_DEPARTMENTS]],
  );
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    url: row.url,
    format: row.format ?? "rss",
    parser: row.parser ?? {},
    family: row.family,
    relevance: row.relevance ?? "context",
    intervalMs: Number(row.interval_ms),
  }));
}

function pick(item: Record<string, unknown>, declared: unknown, candidates: readonly string[]): string {
  if (typeof declared === "string" && typeof item[declared] === "string") return item[declared] as string;
  for (const key of candidates) {
    const value = item[key];
    if (typeof value === "string" && value.trim().length > 0) return value;
  }
  return "";
}

function hostOf(url: string): string {
  try { return new URL(url).host; } catch { return ""; }
}

/**
 * One pass over all live sources. Each source is isolated: a dead feed must
 * never stop the others. Only items with a real feed publication timestamp are
 * inserted, because an inferred timestamp cannot measure publication latency.
 */
export async function collectLiveSourcesOnce(log: (message: string) => void): Promise<LiveCycle> {
  const sources = await listLiveSources();

  const dueSources = selectDueLiveSources(sources);
  if (dueSources.length === 0) return { sourceIds: [], sources: 0, items: 0, inserted: 0 };
  invalidateRelevanceConfig();
  const config = loadRelevanceConfig();
  for (const warning of config.warnings) log(`[pertinence] ${warning}`);
  const counts = { items: 0, inserted: 0 };
  const fetchedAt = new Date();
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (cursor < dueSources.length) {
      const source = dueSources[cursor++] as LiveSource;
      // Le run est ouvert avant la lecture : chaque événement écrit ci-dessous
      // le cite dans `evidence.run_id` (migration 206).
      let runId: number | null = null;
      let runClosed = false;
      try {
        runId = await openRun(source.id);
        const response = await fetchResilient(source.url, { timeoutMs: 8000, maxAttempts: 1, source: source.id });
        if (response.notModified) {
          await closeRun(runId, { itemsIn: 0, itemsNew: 0 });
          runClosed = true;
          await markSourceOk(source.id);
          continue;
        }
        const items = parseNarrativeItems(response.text, source.parser, source.format);
        let itemsNew = 0;
        let duplicates = 0;
        const skipped = { title: 0, date: 0, langue: 0, pertinence: 0, admit: 0 };
        let itemErrors = 0;
        let firstItemError: string | null = null;
        for (const item of items) {
          const title = pick(item, source.parser.titleField, TITLE_FIELDS).slice(0, 400);
          const summary = pick(item, source.parser.summaryField, SUMMARY_FIELDS).slice(0, 2000);
          const link = pick(item, source.parser.linkField, LINK_FIELDS);
          const dateRaw = pick(item, source.parser.dateField, DATE_FIELDS);
          if (title.length === 0) { skipped.title++; continue; }
          const parsed = parseObservedAt(dateRaw, { fetchedAt });
          if (parsed.source !== "feed" || parsed.at === null) { skipped.date++; continue; }
          const langue = languageVerdict(title, summary);
          if (!langue.keep) { skipped.langue++; continue; }
          if (source.relevance !== "strict") {
            const verdict = evaluatePertinence(
              { title, summary, url: link, sourceUrl: link },
              { config, ignoreDomains: [hostOf(source.url)] },
            );
            if (!verdict.relevant) { skipped.pertinence++; continue; }
          }
          const family = isFamily(source.family) && source.family !== "presse" ? source.family : "cti";
          const fingerprint = createHash("sha256").update(`${source.id}|${title}|${parsed.at.toISOString()}`).digest("hex");
          const admitted = admitEvent({
            dedupKey: `live:${fingerprint}`,
            family,
            assertionType: "ambient_signal",
            title,
            summary,
            observedAt: parsed.at.toISOString(),
            severity: 2,
            confidence: "C3",
            sourceId: source.id,
            sourceUrl: link || `urn:source:${source.id}`,
            evidence: withRunId({ live: true, feed: source.name, dateSource: parsed.source }, runId),
            geoType: "unknown",
          });
          if (!admitted.ok) { skipped.admit++; continue; }
          const event = admitted.event;
          const portee = porteeRegionale(`${title} ${summary}`, null);
          let inserted;
          try {
            inserted = await ingestQuery<{ inserted: boolean }>(
            `INSERT INTO event (dedup_key, family, assertion_type, title, summary, observed_at,
               valid_at, at, date_source, date_confidence, severity, confidence, source_id, source_url,
               evidence, geo_type, regional, regional_motif)
             VALUES ($1,$2,$3,$4,$5,$6,$6,now(),$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
             ON CONFLICT (dedup_key) DO NOTHING
             RETURNING (xmax = 0) AS inserted`,
            [event.dedupKey, event.family, event.assertionType, event.title, event.summary ?? null,
              event.observedAt ?? null, parsed.source, parsed.confidence, event.severity,
              event.confidence ?? "C3", event.sourceId, event.sourceUrl ?? `urn:source:${source.id}`,
              JSON.stringify(event.evidence ?? {}), event.geoType, portee.regional, portee.motif],
            );
          } catch (error) {
            itemErrors++;
            firstItemError ??= (error instanceof Error ? error.message : String(error)).slice(0, 500);
            log(`live source ${source.id} item error: ${error instanceof Error ? error.message : String(error)}`);
            continue;
          }
          if (inserted.rows[0]?.inserted) {
            counts.items++;
            itemsNew++;
            counts.inserted++;
          } else {
            // ON CONFLICT DO NOTHING : doublon déjà collecté, pas un nouvel item.
            duplicates++;
          }
        }
        const itemsSkipped = skipped.title + skipped.date + skipped.langue + skipped.pertinence + skipped.admit + duplicates + itemErrors;
        if (itemErrors > 0) {
          // Un insert en échec ne rend pas la source OK : run en erreur et
          // last_error conservé, jamais effacé par markSourceOk.
          const message = firstItemError ?? `${itemErrors} item(s) en erreur`;
          await closeRun(runId, { status: "error", itemsIn: items.length, itemsNew, itemsSkipped, error: message });
          runClosed = true;
          await markSourceError(source.id, message).catch(() => {});
        } else {
          await closeRun(runId, { itemsIn: items.length, itemsNew, itemsSkipped });
          runClosed = true;
          await markSourceOk(source.id);
        }
        log(`live source ${source.id}: ${items.length} item(s), ${itemsNew} new`);
        if (itemsSkipped > 0) {
          log(`live source ${source.id}: skipped title=${skipped.title} date=${skipped.date} langue=${skipped.langue} pertinence=${skipped.pertinence} admit=${skipped.admit} doublons=${duplicates} itemErrors=${itemErrors}`);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (runClosed) {
          // Le run est déjà clôturé : un échec d'une étape suivante ne doit
          // pas déclarer la source en erreur ni tenter une seconde clôture.
          log(`live source ${source.id} post-close step failed: ${message.slice(0, 160)}`);
          continue;
        }
        await markSourceError(source.id, message).catch(() => {});
        if (runId !== null) {
          await closeRun(runId, { status: "error", error: message }).catch(() => {});
        } else {
          // L'ouverture du run elle-même a échoué : on garde la trace d'échec
          // historique, sans prétendre citer un run inexistant.
          await ingestQuery(
            "INSERT INTO collector_run (source_id, finished_at, status, items_in, items_new, error) VALUES ($1, now(), 'error', 0, 0, $2)",
            [source.id, message.slice(0, 500)],
          ).catch(() => {});
        }
        log(`live source ${source.id} failed: ${message.slice(0, 160)}`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, sources.length) }, worker));
  return { sourceIds: sources.map((source) => source.id), sources: sources.length, ...counts };
}

/** consigne l'erreur d'une source sans toucher à son dernier succès. */
export async function markSourceError(sourceId: string, message: string): Promise<void> {
  await ingestQuery("UPDATE source SET last_error_at=now(), last_error=$1 WHERE id=$2", [message.slice(0, 500), sourceId]);
}

/** marque un run réussi ; exporté pour le test de disponibilité DB-M8. */
export async function markSourceOk(sourceId: string): Promise<void> {
  await ingestQuery("UPDATE source SET last_ok_at=now(), pret_a_collecter=true, last_error=NULL, last_error_at=NULL WHERE id=$1", [sourceId]);
}

/**
 * Start the independent loop. Returns a stop function so tests and scripts
 * can own the timer. `RADAR_LIVE=0` disables it without touching the config.
 */
export function startLiveStream(log: (message: string) => void): () => void {
  if (process.env.RADAR_LIVE === "0") return () => {};
  let running = false;
  const tick = async (): Promise<void> => {
    if (running) return;
    running = true;
    const started = Date.now();
    try {
      const cycle = await collectLiveSourcesOnce(log);
      log(`live stream: ${cycle.sources} source(s), ${cycle.inserted} item(s) in ${Date.now() - started} ms`);
    } catch (error) {
      log(`live stream error: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => { void tick(); }, liveTickMs());
  timer.unref();
  return () => clearInterval(timer);
}
