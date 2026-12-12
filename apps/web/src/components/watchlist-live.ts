import type { Alert, WatchlistItem } from "../api";

/**
 * Logique pure de la veille en direct : fusion des alertes REST/SSE et export.
 * Aucun DOM, aucun React : ce module s'exécute tel quel pour vérifier la sortie.
 */

/** Alertes gardées pour la vue et son export. */
export const WATCHLIST_ALERT_LIMIT = 200;

/** Une alerte réduite aux champs utiles à la veille et à l'export. */
export type WatchlistAlertRow = {
  id: number;
  createdAt: string;
  severity: number;
  status: string;
  ruleId: string;
  orgId: number | null;
  /** Slug d'organisation de la liste, quand l'alerte nomme une org suivie. */
  orgRef: string | null;
  title: string;
  scope: string | null;
};

/** Champs communs à `Alert` (REST) et `LiveAlert` (SSE). Le statut SSE est
 *  une chaîne libre côté flux (`LiveAlert.status: string`) : la source
 *  accepte donc `string`, pas seulement l'union REST `AlertStatus`. */
export type AlertSource = Omit<
  Pick<Alert, "id" | "title" | "severity" | "status" | "rule_id" | "org_id" | "created_at">,
  "status"
> & { status: string; scope?: string | null };

/** Organisations suivies par une liste : seules elles filtrent les alertes. */
export function watchedOrgIds(items: WatchlistItem[]): Set<number> {
  const ids = new Set<number>();
  for (const item of items) if (item.kind === "org" && item.orgId !== null) ids.add(item.orgId);
  return ids;
}

/** org_id → slug, pour nommer une alerte sans refaire d'appel.
 *  Une session peut porter deux éléments pour la même org : le premier gagne. */
export function orgRefMap(items: WatchlistItem[]): Map<number, string> {
  const refs = new Map<number, string>();
  for (const item of items) {
    if (item.kind !== "org" || item.orgId === null || refs.has(item.orgId)) continue;
    refs.set(item.orgId, item.ref);
  }
  return refs;
}

/** Fusion sans doublon (par id), plafonnée : les alertes SSE et REST convergent.
 *  Recent d'abord ; une date absente ne passe pas devant une date connue. */
export function mergeWatchlistAlerts(
  initial: WatchlistAlertRow[],
  live: WatchlistAlertRow[],
  limit = WATCHLIST_ALERT_LIMIT,
): WatchlistAlertRow[] {
  const seen = new Set<number>();
  const out: WatchlistAlertRow[] = [];
  const ordered = [...initial, ...live].sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));
  for (const row of ordered) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    out.push(row);
    if (out.length >= limit) break;
  }
  return out;
}

/** Ajout d'une alerte entrante, idempotent par id. */
export function addWatchlistAlert(
  rows: WatchlistAlertRow[],
  row: WatchlistAlertRow,
  limit = WATCHLIST_ALERT_LIMIT,
): WatchlistAlertRow[] {
  return mergeWatchlistAlerts([row], rows, limit);
}

/** L'alerte ne dit pas le slug : il vient de la liste, ou reste absent. */
export function alertToRow(alert: AlertSource, orgRefs: Map<number, string>): WatchlistAlertRow {
  return {
    id: alert.id,
    createdAt: alert.created_at,
    severity: alert.severity,
    status: alert.status,
    ruleId: alert.rule_id,
    orgId: alert.org_id,
    orgRef: alert.org_id === null ? null : orgRefs.get(alert.org_id) ?? null,
    title: alert.title,
    scope: alert.scope ?? null,
  };
}

const CSV_COLUMNS: { key: keyof WatchlistAlertRow; label: string }[] = [
  { key: "id", label: "id" },
  { key: "createdAt", label: "created_at" },
  { key: "severity", label: "severity" },
  { key: "status", label: "status" },
  { key: "ruleId", label: "rule" },
  { key: "orgId", label: "org_id" },
  { key: "orgRef", label: "org" },
  { key: "title", label: "title" },
];

function csvCell(value: string | number | null): string {
  if (value === null) return "";
  // Neutralise l'injection de formule CSV : un tableur exécute une cellule
  // commençant par =, +, - ou @ (même après des blancs). L'apostrophe préfixe
  // force le texte sans altérer la valeur affichée.
  const text = /^[ \t]*[=+\-@]/.test(String(value)) ? `'${String(value)}` : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** CSV avec en-têtes stables ; le BOM est ajouté au Blob, pas ici. */
export function toWatchlistCsv(rows: WatchlistAlertRow[]): string {
  const lines = [CSV_COLUMNS.map((column) => column.label).join(",")];
  for (const row of rows) lines.push(CSV_COLUMNS.map((column) => csvCell(row[column.key])).join(","));
  return lines.join("\r\n") + "\r\n";
}

export function toWatchlistJson(rows: WatchlistAlertRow[]): string {
  return `${JSON.stringify(rows, null, 2)}\n`;
}

/** Nom de fichier sûr : le slug est nettoyé, la date est celle du jour. */
export function watchlistExportFilename(
  slug: string,
  format: "csv" | "json",
  date: Date = new Date(),
): string {
  const safe = slug.replace(/[^a-z0-9-]+/gi, "-").replace(/^-+|-+$/g, "") || "veille";
  return `watchlist-${safe}-${date.toISOString().slice(0, 10)}.${format}`;
}
