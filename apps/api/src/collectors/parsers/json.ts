function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function pickPath(root: unknown, path: string): unknown {
  let node: unknown = root;
  for (const key of path.split(".")) {
    if (!isObject(node)) return undefined;
    node = node[key];
  }
  return node;
}

const MAX_DEPTH = 5;

const KNOWN_FEED_KEYS = ["items", "data", "results", "entries", "articles", "vulnerabilities", "alerts", "records", "feed", "rows"];

export function findObjectArray(node: unknown, depth = 0): Record<string, unknown>[] | null {
  if (depth > MAX_DEPTH) return [];
  if (Array.isArray(node)) {
    const objs = node.filter(isObject);
    if (objs.length > 0) return objs;
    const founds: Record<string, unknown>[][] = [];
    let ambiguous = false;
    for (const v of node) {
      const r = findObjectArray(v, depth + 1);
      if (r === null) { ambiguous = true; continue; }
      if (r.length) founds.push(r);
    }
    if (ambiguous && founds.length === 0) return null;
    if (founds.length > 1) return null;
    return founds[0] ?? [];
  }
  if (isObject(node)) {
    const present = KNOWN_FEED_KEYS.filter((k) => k in node);
    const knownResults: Record<string, unknown>[][] = [];
    let ambiguous = false;
    for (const k of present) {
      const r = findObjectArray(node[k], depth + 1);
      if (r === null) { ambiguous = true; continue; }
      if (r.length) knownResults.push(r);
    }
    if (knownResults.length === 1) return knownResults[0];
    if (knownResults.length > 1) return null;
    if (ambiguous && present.length > 0) return null;
    const valResults: Record<string, unknown>[][] = [];
    for (const v of Object.values(node)) {
      const r = findObjectArray(v, depth + 1);
      if (r === null) { ambiguous = true; continue; }
      if (r.length) valResults.push(r);
    }
    if (valResults.length === 1) return valResults[0];
    if (valResults.length > 1) return null;
    if (ambiguous) return null;
    return [];
  }
  return [];
}

/** Cause d'erreur bornée pour les logs : une ligne, 200 caractères. */
function causeTronquee(error: unknown): string {
  return String(error instanceof Error ? error.message : error).replace(/\s+/g, " ").trim().slice(0, 200);
}

/** Un journal en panne ne doit jamais transformer un repli silencieux en échec d'ingestion. */
function signalerErreur(onParseError: ((message: string) => void) | undefined, message: string): void {
  try { onParseError?.(message); } catch { /* repli inchangé */ }
}

export function parseJsonItems(body: string, itemsPath?: string, onParseError?: (message: string) => void): Record<string, unknown>[] {
  let data: unknown;
  try { data = JSON.parse(body); } catch (error) {
    signalerErreur(onParseError, `JSON illisible (${body.length} o) — ${causeTronquee(error)}`);
    return [];
  }
  if (itemsPath) {
    const node = pickPath(data, itemsPath);
    if (Array.isArray(node)) return node.filter(isObject);
    if (isObject(node)) return [node];
  }
  if (Array.isArray(data)) return data.filter(isObject);
  return findObjectArray(data, 0) ?? [];

}

function sameOrigin(a: string, b: string): boolean {
  try { return new URL(a).origin === new URL(b).origin; } catch { return false; }
}

export async function fetchJsonWithPagination(
  initialUrl: string,
  initialBody: string,
  fetchText: (url: string) => Promise<string>,
  maxPages = 5,
  onParseError?: (message: string) => void,
): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];
  const seenUrls = new Set<string>([initialUrl]);
  let url = initialUrl;
  let body = initialBody;
  for (let page = 0; page < maxPages; page++) {
    let data: unknown;
    try { data = JSON.parse(body); } catch (error) {
      signalerErreur(onParseError, `pagination JSON : page ${page} (${url}) illisible, partiel conservé — ${causeTronquee(error)}`);
      break;
    }
    const found = Array.isArray(data) ? data.filter(isObject) : (findObjectArray(data, 0) ?? []);
    const items = found;
    // try itemsPath-like common fields on root
    if (items.length === 0 && isObject(data)) {
      for (const k of ["items", "data", "results", "entries", "articles", "vulnerabilities"]) {
        const v = (data as Record<string, unknown>)[k];
        if (Array.isArray(v)) { for (const o of v) if (isObject(o)) out.push(o); break; }
      }
    } else {
      out.push(...items);
    }
    if (!isObject(data)) break;
    const next = [data.next, data.next_url, (data as any).nextUrl, isObject(data.pagination) ? (data.pagination as any).next : null, isObject(data.links) ? (data.links as any).next : null]
      .find((v): v is string => typeof v === "string" && /^https?:\/\//.test(v));
    if (!next || seenUrls.has(next) || !sameOrigin(initialUrl, next)) break;
    seenUrls.add(next);
    url = next;
    try { body = await fetchText(url); } catch (error) {
      signalerErreur(onParseError, `pagination JSON : page ${page + 1} (${url}) en échec, partiel conservé — ${causeTronquee(error)}`);
      break;
    }

  }
  // dedupe by JSON string of identifying fields
  const seen = new Set<string>();
  const deduped: Record<string, unknown>[] = [];
  for (const item of out) {
    const key = String(item.id ?? item.url ?? item.link ?? item.guid ?? item.title ?? item.name ?? JSON.stringify(item).slice(0, 120));
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(item);
  }
  return deduped;
}
