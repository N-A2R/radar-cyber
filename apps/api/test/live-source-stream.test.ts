/**
 * Continuous stream: eligibility and per-item latency measurement.
 *
 * Both tests read the effects in the database: the source catalogue decides
 * which sources enter the fast lane, and the insert trigger records the delay
 * between a feed publication and its storage. No network is used.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { query } from "../src/db.js";
import { collectLiveSourcesOnce, listLiveSources, liveTickMs } from "../src/collecte/live.js";
import { supprimerEvenementsArchivees } from "./helpers/archive-delete.js";

const TAG = `live${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const IDS = {
  naRegion: `test:${TAG}:region`,
  naDepartment: `test:${TAG}:dept`,
  outside: `test:${TAG}:outside`,
  disabled: `test:${TAG}:disabled`,
  ordinary: `test:${TAG}:ordinary`,
  doublon: `test:${TAG}:doublon`,
  echecInsert: `test:${TAG}:echec`,
};

async function source(id: string, opts: { region: string; department: string; live: boolean; enabled: boolean; url?: string }): Promise<void> {
  await query(
    `INSERT INTO source (id, name, family, url, format, relevance, region, department, enabled, live, live_interval_ms)
     VALUES ($1, $2, 'cti', $7, 'rss', 'strict', $3, $4, $5, $6, 5000)`,
    [id, `Live Cyber Source ${TAG}`, opts.region, opts.department, opts.enabled, opts.live, opts.url ?? "https://example.invalid/live"],
  );
}

const RSS_VIDE = `<?xml version="1.0"?><rss version="2.0"><channel><title>vide</title></channel></rss>`;

function rssAvecItem(titre: string, lien: string, pubDate: string): string {
  return `<?xml version="1.0"?><rss version="2.0"><channel><title>flux</title>`
    + `<item><title>${titre}</title><link>${lien}</link><description>Fuite de données confirmée par l'éditeur.</description><pubDate>${pubDate}</pubDate></item>`
    + `</channel></rss>`;
}

/** Stub du fetch global : les URLs hors `feed` rendent un flux vide. */
async function avecFlux(feed: { url: string; xml: string }, fn: () => Promise<void>): Promise<void> {
  const originalFetch = globalThis.fetch;
  const previousEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = "test";
  globalThis.fetch = (async (input: string | URL) => {
    const url = String(input);
    return new Response(url.includes(feed.url) ? feed.xml : RSS_VIDE, { status: 200, headers: { "content-type": "application/rss+xml" } });
  }) as typeof fetch;
  try {
    await fn();
  } finally {
    globalThis.fetch = originalFetch;
    if (previousEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousEnv;
  }
}

test("live tick is bounded and configurable", () => {
  const previous = process.env.RADAR_LIVE_TICK_MS;
  try {
    delete process.env.RADAR_LIVE_TICK_MS;
    assert.equal(liveTickMs(), 15_000);
    process.env.RADAR_LIVE_TICK_MS = "2500";
    assert.equal(liveTickMs(), 2500);
    process.env.RADAR_LIVE_TICK_MS = "-7";
    assert.equal(liveTickMs(), 15_000, "an invalid value must not produce a busy loop");
    process.env.RADAR_LIVE_TICK_MS = "  ";
    assert.equal(liveTickMs(), 15_000, "une variable vide retombe sur le défaut");
    process.env.RADAR_LIVE_TICK_MS = "999999";
    assert.equal(liveTickMs(), 60_000, "un délai trop long est plafonné");
  } finally {
    if (previous === undefined) delete process.env.RADAR_LIVE_TICK_MS;
    else process.env.RADAR_LIVE_TICK_MS = previous;
  }
});

test("only enabled Nouvelle-Aquitaine sources enter the live lane", async () => {
  await source(IDS.naRegion, { region: "nouvelle-aquitaine", department: "", live: true, enabled: true });
  await source(IDS.naDepartment, { region: "", department: "64", live: true, enabled: true });
  await source(IDS.outside, { region: "occitanie", department: "31", live: true, enabled: true });
  await source(IDS.disabled, { region: "nouvelle-aquitaine", department: "33", live: true, enabled: false });
  await source(IDS.ordinary, { region: "nouvelle-aquitaine", department: "33", live: false, enabled: true });

  const rows = await listLiveSources();
  const ids = rows.filter((row) => Object.values(IDS).includes(row.id)).map((row) => row.id).sort();
  assert.deepEqual(ids, [IDS.naDepartment, IDS.naRegion].sort());
  assert.equal(rows.find((row) => row.id === IDS.naRegion)?.intervalMs, 5000);
});

test("the trigger records publication-to-record latency at insert time", async () => {
  // Horodatages explicites puisés dans l'horloge SQL : le trigger mesure la
  // latence entre ces deux instants, sans jamais consulter Date.now() côté test.
  const { rows: clocks } = await query<{ published_at: Date; recorded_at: Date }>(
    `SELECT now() - interval '2500 milliseconds' AS published_at, now() AS recorded_at`,
  );
  const publishedAt = clocks[0]!.published_at;
  const recordedAt = clocks[0]!.recorded_at;
  for (const id of [IDS.naRegion, IDS.ordinary]) {
    await query(
      `INSERT INTO event (dedup_key, family, assertion_type, title, source_id, observed_at, created_at, date_source, date_confidence, source_url, evidence)
       VALUES ($1, 'cti', 'ambient_signal', $2, $3, $4, $5, 'feed', 'high', 'https://example.invalid/event', '{"run_id":"1"}'::jsonb)`,
      [`live-test:${TAG}:${id}`, `Cyber exercise ${TAG}`, id, publishedAt, recordedAt],
    );
  }
  const { rows } = await query<{ source_id: string; latency_ms: number; published_at: string; recorded_at: string }>(
    `SELECT source_id, latency_ms, published_at, recorded_at FROM source_live_item WHERE source_id = ANY($1::text[])`,
    [Object.values(IDS)],
  );
  assert.equal(rows.length, 1, "a source outside the live lane must not create latency rows");
  const row = rows[0];
  assert.equal(row?.source_id, IDS.naRegion);
  assert.equal(row?.latency_ms, 2500, "latency must match the seeded publication and record times");
  assert.equal(new Date(row?.published_at ?? "").getTime(), publishedAt.getTime());
  assert.equal(new Date(row?.recorded_at ?? "").getTime(), recordedAt.getTime());
  assert.ok(recordedAt.getTime() > publishedAt.getTime());
});

test("live : un doublon (ON CONFLICT) compte en skipped, itemsIn = itemsNew + itemsSkipped", async () => {
  const url = `https://example.invalid/live-${TAG}-doublon`;
  const titre = `Fuite de données ${TAG} chez un éditeur`;
  const lien = `https://example.invalid/article-${TAG}`;
  await source(IDS.doublon, { region: "nouvelle-aquitaine", department: "", live: true, enabled: true, url });
  // Récent : le trigger source_live_item borne la latence en int4.
  const publieLe = new Date(Math.floor((Date.now() - 3_600_000) / 1000) * 1000);
  const fingerprint = createHash("sha256").update(`${IDS.doublon}|${titre}|${publieLe.toISOString()}`).digest("hex");
  await query(
    `INSERT INTO event (dedup_key, family, assertion_type, title, source_id, observed_at, date_source, date_confidence, source_url, evidence)
     VALUES ($1, 'cti', 'ambient_signal', $2, $3, $5, 'feed', 'high', $4, '{"run_id":"1"}'::jsonb)`,
    [`live:${fingerprint}`, titre, IDS.doublon, lien, publieLe.toISOString()],
  );
  await avecFlux({ url, xml: rssAvecItem(titre, lien, publieLe.toUTCString()) }, async () => {
    await collectLiveSourcesOnce(() => {});
  });
  const { rows } = await query<{ status: string; items_in: number; items_new: number; items_skipped: number }>(
    `SELECT status, items_in, items_new, items_skipped FROM collector_run WHERE source_id = $1 ORDER BY id DESC LIMIT 1`,
    [IDS.doublon],
  );
  assert.equal(rows[0]?.status, "ok");
  assert.equal(rows[0]?.items_in, 1);
  assert.equal(rows[0]?.items_new, 0);
  assert.equal(rows[0]?.items_skipped, 1, "le doublon doit être compté en skipped");
  assert.equal(rows[0]?.items_in, (rows[0]?.items_new ?? 0) + (rows[0]?.items_skipped ?? 0));
});

test("live : un insert en échec ne marque pas la source OK et ne compte pas l'item", async () => {
  const url = `https://example.invalid/live-${TAG}-echec`;
  const titre = `Rançongiciel ${TAG} revendiqué contre une mairie`;
  const lien = `https://example.invalid/article-echec-${TAG}`;
  const fonction = `live_fail_${TAG}`;
  const declencheur = `live_fail_trg_${TAG}`;
  await source(IDS.echecInsert, { region: "nouvelle-aquitaine", department: "", live: true, enabled: true, url });
  await query(`CREATE OR REPLACE FUNCTION ${fonction}() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'boom-insert-echec'; END; $$ LANGUAGE plpgsql`);
  await query(`CREATE TRIGGER ${declencheur} BEFORE INSERT ON event FOR EACH ROW WHEN (NEW.source_id = '${IDS.echecInsert}') EXECUTE FUNCTION ${fonction}()`);
  let cycleItems = -1;
  try {
    await avecFlux({ url, xml: rssAvecItem(titre, lien, new Date(Date.now() - 3_600_000).toUTCString()) }, async () => {
      cycleItems = (await collectLiveSourcesOnce(() => {})).items;
    });
  } finally {
    await query(`DROP TRIGGER IF EXISTS ${declencheur} ON event`).catch(() => {});
    await query(`DROP FUNCTION IF EXISTS ${fonction}()`).catch(() => {});
  }
  assert.equal(cycleItems, 0, "un item dont l'insert échoue ne doit pas incrémenter counts.items");
  const { rows: runs } = await query<{ status: string; items_in: number; items_new: number; items_skipped: number; error: string | null }>(
    `SELECT status, items_in, items_new, items_skipped, error FROM collector_run WHERE source_id = $1 ORDER BY id DESC LIMIT 1`,
    [IDS.echecInsert],
  );
  assert.equal(runs[0]?.status, "error");
  assert.equal(runs[0]?.items_in, 1);
  assert.equal(runs[0]?.items_new, 0);
  assert.equal(runs[0]?.items_skipped, 1);
  assert.match(runs[0]?.error ?? "", /boom-insert-echec/);
  const { rows: sources } = await query<{ last_ok_at: Date | null; last_error: string | null; pret: boolean | null }>(
    `SELECT last_ok_at, last_error, pret_a_collecter AS pret FROM source WHERE id = $1`,
    [IDS.echecInsert],
  );
  assert.equal(sources[0]?.last_ok_at, null, "la source ne doit pas passer OK");
  assert.notEqual(sources[0]?.pret, true);
  assert.match(sources[0]?.last_error ?? "", /boom-insert-echec/);
});

after(async () => {
  await query("DELETE FROM source_live_item WHERE source_id = ANY($1::text[])", [Object.values(IDS)]).catch(() => {});
  await supprimerEvenementsArchivees("source_id = ANY($1::text[])", [Object.values(IDS)]).catch(() => {});
  await query("DELETE FROM source WHERE id = ANY($1::text[])", [Object.values(IDS)]).catch(() => {});
});
