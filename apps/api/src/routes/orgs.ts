import { badRequest, notFound, unauthorized } from "../errors.js";
import type { FastifyInstance } from "fastify";
import { query } from "../db.js";
import { requireAuth, resolveUser } from "../middleware/auth.js";
import { createOrgFromHint, createOrgFromHintSchema } from "../quarantine/from-hint.js";
import { desaccords, regrouper, resume } from "../analyse/corroboration.js";
import { publieesPourOrg } from "../domain/rectification.js";
import { construireHistorique } from "../analyse/historique.js";
import { parseBody, invalidBody } from "./body-validation.js";
import { evenementPublicSql, PUBLIC_COLUMN } from "../security/tlp.js";

type OrgListRow = {
  id: number;
  name: string;
  slug: string;
  kind: string;
  sector: string | null;
  city: string | null;
  dept: string | null;
  website: string | null;
  domain: string | null;
  lat: number | null;
  lon: number | null;
  event_count: number;
  effectif_min: number | null;
  exposure_score: number | null;
};

type OrgRow = Omit<OrgListRow, "event_count"> & { created_at: string };

type CountRow = { n: number };
type KindRow = { kind: string; n: number };
type FamilyRow = { family: string; n: number };

type AssetRecentRow = {
  id: number;
  kind: string;
  value: string;
  first_seen: string;
  source: string | null;
};

type EventRecentRow = {
  id: string;
  title: string;
  family: string;
  severity: number;
  observed_at: string | null;
};

type ClaimRecentRow = {
  id: string;
  source: string;
  groupe: string | null;
  tlp: string;
  claimed_at: string | null;
};

type ExposureRow = { month: string; n: number };

type AliasRow = { alias: string };
type DomainRow = { value: string };
type RelatedOrgRow = { id: number; name: string; kind: string; relation: string };

function mapOrg(row: OrgListRow) {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    kind: row.kind,
    sector: row.sector,
    city: row.city,
    dept: row.dept,
    website: row.website,
    domain: row.domain,
    lat: row.lat,
    lon: row.lon,
    eventCount: row.event_count,
    effectifMin: row.effectif_min,
    exposureScore: row.exposure_score,
  };
}

const ORGS_LIMIT_DEFAULT = 500;
const ORGS_LIMIT_MAX = 2000;
const ORGS_OFFSET_MAX = 10000;

/** `limit`/`offset` bornés : la forme historique (tableau d'orgs) est conservée. */
function paginationOrgs(q: Record<string, string | undefined>) {
  const lire = (nom: string, brut: string | undefined, defaut: number, min: number, max: number) => {
    if (brut === undefined) return defaut;
    const n = Number(brut);
    // Même règle que asOf : une valeur invalide ne retombe pas en silence sur
    // le défaut, le client croirait paginer sur sa demande.
    if (!Number.isSafeInteger(n) || n < min) throw badRequest(`${nom} invalide`);
    return Math.min(n, max);
  };
  return {
    limit: lire("limit", q.limit, ORGS_LIMIT_DEFAULT, 1, ORGS_LIMIT_MAX),
    offset: lire("offset", q.offset, 0, 0, ORGS_OFFSET_MAX),
  };
}

const ORGS_ASOF_CTE = `WITH valides AS (
     SELECT DISTINCT ON (org_id) org_id AS id, name, slug, kind, sector, city, dept, website, domain, lat, lon,
            effectif_min
     FROM org_history
     WHERE valid_from <= $1::timestamptz AND (valid_to IS NULL OR valid_to > $1::timestamptz)
     ORDER BY org_id, recorded_at DESC, id DESC
   )`;

export default async function (app: FastifyInstance) {

  /**
   * Crée une organisation depuis un indice de revendication, ou rend
   * l'existante. L'indice étranger n'a pas de SIREN : la décision est portée
   * par la source et la preuve, journalisées avec la création.
   */
  app.post("/orgs/from-hint", { preHandler: requireAuth() }, async (req, reply) => {
    const parsed = parseBody(createOrgFromHintSchema, req.body);
    if (!parsed.success) return invalidBody(reply, parsed.error);
    const result = await createOrgFromHint(parsed.data);
    reply.code(result.created ? 201 : 200);
    return result;
  });
  app.get("/orgs", async (req, reply) => {
    const q = (req.query as Record<string, string | undefined>) ?? {};
    const { limit, offset } = paginationOrgs(q);
    const asOfRaw = q.asOf ?? (q as Record<string, string | undefined>).as_of ?? null;
    let asOf: string | null = null;
    if (asOfRaw) {
      const t = Date.parse(asOfRaw);
      // Une date invalide ne doit pas etre ignoree en silence : on repondrait
      // les organisations actuelles comme si c'etait l'etat a cette date.
      if (Number.isNaN(t)) throw badRequest("asOf invalide");
      asOf = new Date(t).toISOString();
    }
    const entetes = (total: number) => {
      reply.header("X-Total-Count", String(total));
      reply.header("X-Limit", String(limit));
      reply.header("X-Offset", String(offset));
    };
    if (!asOf) {
      // La page est triée par (name, id) via org_name_id_idx ; seuls ses
      // événements sont comptés (event_org_idx). Trier et agréger 1,67 M
      // organisations coûtait 18 s et 396 Mo de JSON.
      const [page, total] = await Promise.all([
        query<OrgListRow>(
          `WITH page AS (
             SELECT o.id, o.name, o.slug, o.kind, o.sector, o.city, o.dept, o.website, o.domain, o.lat, o.lon, o.effectif_min
             FROM org o WHERE o.valid_to IS NULL
             ORDER BY o.name, o.id LIMIT $1 OFFSET $2
           )
           SELECT p.id, p.name, p.slug, p.kind, p.sector, p.city, p.dept, p.website, p.domain, p.lat, p.lon,
                  (SELECT count(*)::int FROM event e WHERE e.org_id = p.id AND ${evenementPublicSql("e")}) AS event_count,
                  p.effectif_min,
                  (SELECT os.score FROM org_score os WHERE os.org_id = p.id AND os.referentiel = 'ctem-priorite@1') AS exposure_score
           FROM page p ORDER BY p.name, p.id`,
          [limit, offset],
        ),
        query<{ n: number }>("SELECT count(*)::int AS n FROM org WHERE valid_to IS NULL"),
      ]);
      entetes(total.rows[0]?.n ?? page.rows.length);
      return page.rows.map(mapOrg);
    }
    const [page, total] = await Promise.all([
      query<OrgListRow>(
        `${ORGS_ASOF_CTE},
         page AS (SELECT v.* FROM valides v ORDER BY v.name, v.id LIMIT $2 OFFSET $3)
         SELECT p.id, p.name, p.slug, p.kind, p.sector, p.city, p.dept, p.website, p.domain, p.lat, p.lon,
                (SELECT count(*)::int FROM event e WHERE e.org_id = p.id AND ${evenementPublicSql("e")}) AS event_count,
                p.effectif_min,
                (SELECT os.score FROM org_score os WHERE os.org_id = p.id AND os.referentiel = 'ctem-priorite@1') AS exposure_score
         FROM page p ORDER BY p.name, p.id`,
        [asOf, limit, offset],
      ),
      query<{ n: number }>(`${ORGS_ASOF_CTE} SELECT count(*)::int AS n FROM valides`, [asOf]),
    ]);
    entetes(total.rows[0]?.n ?? page.rows.length);
    return page.rows.map(mapOrg);
  });

  /**
   * Fiche complète d'une organisation : identité (alias, domaines, liens),
   * événements récents (20), actifs, revendications, exposition et profil
   * multi-sources. Chaque bloc est une requête bornée dédiée, exécutée en
   * parallèle : aucun chargement de table en mémoire.
   */
  app.get("/orgs/:id", async (req, reply) => {
    const user = await resolveUser(req);
    if (!user) {
      throw unauthorized();
    }

    const rawId = (req.params as { id: string }).id;
    if (!/^\d+$/.test(rawId)) {
      throw notFound();
    }
    const orgId = Number(rawId);
    // \d+ seul laisse passer des entiers hors zone sûre : Number() les arrondit
    // (…993 → …992, une AUTRE organisation) ou les explose (1e23).
    if (!Number.isSafeInteger(orgId) || orgId <= 0) throw notFound();

    const orgRes = await query<OrgRow>(
      `SELECT id, name, slug, kind, sector, city, dept, website, domain, lat, lon, created_at,
              effectif_min,
              (SELECT os.score FROM org_score os WHERE os.org_id = org.id AND os.referentiel = 'ctem-priorite@1') AS exposure_score
       FROM org WHERE id=$1 AND valid_to IS NULL`,
      [orgId]
    );
    const org = orgRes.rows[0];
    if (!org) {
      throw notFound();
    }

    // Les revendications ne portent qu'un libellé libre : on le confronte au
    // nom, au slug et au domaine (avec et sans préfixe www.).
    const hints = [org.name, org.slug, org.domain, org.domain ? `www.${org.domain}` : null]
      .filter((v): v is string => typeof v === "string" && v.length > 0)
      .map((v) => v.toLowerCase());

    const [
      assetsTotal,
      assetsByKind,
      assetsRecent,
      eventsTotal,
      eventsByFamily,
      eventsRecent,
      claimsTotal,
      claimsRecent,
      exposure,
      aliasRows,
      domainRows,
      relatedRows,
      sourceCountRows,
      rectifications,
    ] = await Promise.all([
      query<CountRow>("SELECT COUNT(*)::int AS n FROM asset WHERE org_id=$1", [orgId]),
      query<KindRow>(
        "SELECT kind, COUNT(*)::int AS n FROM asset WHERE org_id=$1 GROUP BY kind ORDER BY n DESC, kind",
        [orgId]
      ),
      query<AssetRecentRow>(
        `SELECT a.id, a.kind, a.value, a.created_at AS first_seen,
                (SELECT e.source_id FROM event e
                  WHERE e.asset_id=a.id
                    AND ${evenementPublicSql("e")}
                  ORDER BY e.observed_at DESC NULLS LAST, e.id DESC
                  LIMIT 1) AS source
         FROM asset a
         WHERE a.org_id=$1
         ORDER BY a.created_at DESC, a.id DESC
         LIMIT 10`,
        [orgId]
      ),
      query<CountRow>(`SELECT COUNT(*)::int AS n FROM event e WHERE e.org_id=$1 AND ${evenementPublicSql("e")}`, [orgId]),
      query<FamilyRow>(
        `SELECT family, COUNT(*)::int AS n FROM event e WHERE e.org_id=$1 AND ${evenementPublicSql("e")} GROUP BY family ORDER BY n DESC, family`,
        [orgId]
      ),
      query<EventRecentRow>(
        `SELECT id, title, family, severity, observed_at
         FROM event e WHERE e.org_id=$1 AND ${evenementPublicSql("e")}
         ORDER BY observed_at DESC NULLS LAST, id DESC
         LIMIT 20`,
        [orgId]
      ),
      query<CountRow>(
        `SELECT COUNT(*)::int AS n FROM quarantine_raw q WHERE lower(q.org_hint) = ANY($1::text[]) AND upper(btrim(coalesce(q.tlp, ''))) IN ${PUBLIC_COLUMN}`,
        [hints]
      ),
      query<ClaimRecentRow>(
        `SELECT id, source, groupe, tlp, claimed_at
         FROM quarantine_raw q WHERE lower(q.org_hint) = ANY($1::text[]) AND upper(btrim(coalesce(q.tlp, ''))) IN ${PUBLIC_COLUMN}
         ORDER BY q.claimed_at DESC NULLS LAST, q.id DESC
         LIMIT 10`,
        [hints]
      ),
      query<ExposureRow>(
        `SELECT to_char(m, 'YYYY-MM') AS month, COUNT(e.id)::int AS n
         FROM generate_series(
                date_trunc('month', now()) - interval '11 months',
                date_trunc('month', now()),
                interval '1 month'
              ) AS m
         LEFT JOIN event e
           ON e.org_id=$1 AND e.observed_at >= m AND e.observed_at < m + interval '1 month'
          AND ${evenementPublicSql("e")}
         GROUP BY m
         ORDER BY m`,
        [orgId]
      ),
      query<AliasRow>(
        `SELECT a.alias FROM org_alias a
          WHERE a.org_id=$1 AND a.status='active' AND a.valid_to IS NULL
          ORDER BY lower(a.alias) LIMIT 50`,
        [orgId]
      ),
      query<DomainRow>(
        `WITH candidats AS (
           SELECT value FROM asset WHERE org_id=$1 AND kind IN ('domain','subdomain')
           UNION ALL SELECT domain FROM org WHERE id=$1
           UNION ALL SELECT website FROM org WHERE id=$1
         ), normes AS (
           SELECT regexp_replace(
                    regexp_replace(regexp_replace(lower(btrim(value)), '^https?://', ''),
                                   '^www\\.', ''),
                    '/.*$', '') AS value
           FROM candidats
         )
         SELECT DISTINCT value FROM normes WHERE value <> '' ORDER BY value LIMIT 50`,
        [orgId]
      ),
      query<RelatedOrgRow>(
        `SELECT id, name, kind, relation FROM (
           SELECT p.id, p.name, p.kind, 'mere'::text AS relation
             FROM org p JOIN org o ON o.parent_org_id=p.id
            WHERE o.id=$1 AND o.valid_to IS NULL
           UNION
           SELECT c.id, c.name, c.kind, 'etablissement'::text
             FROM org c WHERE c.parent_org_id=$1 AND c.valid_to IS NULL
         ) l ORDER BY name LIMIT 20`,
        [orgId]
      ),
      query<CountRow>(
        `SELECT COUNT(DISTINCT source_id)::int AS n FROM event e WHERE e.org_id=$1 AND ${evenementPublicSql("e")}`,
        [orgId]
      ),
      publieesPourOrg(orgId),
    ]);

    // Ce que l'organisation a vécu, regroupé par fait plutôt que par ligne.
    // Deux sources qui décrivent le même incident ne sont pas deux incidents ;
    // deux sources qui se contredisent ne sont pas du bruit.
    const faits = await query<{
      id: string;
      family: string;
      severity: number;
      assertion_type: string;
      source_id: string;
      date: string;
      org_id: number | null;
      title: string;
    }>(
      // 500 lignes suffisent pour le regroupement et bornent la latence : sur
      // une organisation à 5 000 événements, charger tout le stock pour n'en
      // montrer que 20 serait payer 250 fois le prix de l'information.
      `SELECT e.id::text AS id, e.family, e.severity, e.assertion_type, e.source_id,
              COALESCE(e.observed_at, e.collected_at)::text AS date, e.org_id, e.title
         FROM event e
        WHERE e.org_id = $1
          AND COALESCE(e.observed_at, e.collected_at) >= now() - interval '180 days'
          AND ${evenementPublicSql("e")}
        ORDER BY COALESCE(e.observed_at, e.collected_at) DESC
        LIMIT 500`,
      [orgId],
    );
    const groupes = regrouper(
      faits.rows.map((row) => ({
        id: row.id,
        family: row.family,
        severity: Number(row.severity),
        assertionType: row.assertion_type,
        sourceId: row.source_id,
        date: row.date,
        orgId: row.org_id,
        title: row.title,
      })),
    );
    const conflits = desaccords(groupes);

    return {
      org: {
        id: org.id,
        name: org.name,
        slug: org.slug,
        kind: org.kind,
        sector: org.sector,
        city: org.city,
        dept: org.dept,
        website: org.website,
        domain: org.domain,
        lat: org.lat,
        lon: org.lon,
        created_at: org.created_at,
        effectifMin: org.effectif_min,
        exposureScore: org.exposure_score,
      },
      aliases: aliasRows.rows.map((r) => r.alias),
      domains: domainRows.rows.map((r) => r.value),
      relatedOrgs: relatedRows.rows.map((r) => ({
        id: r.id,
        name: r.name,
        kind: r.kind,
        relation: r.relation === "mere" ? ("mere" as const) : ("etablissement" as const),
      })),
      sourceCount: sourceCountRows.rows[0]?.n ?? 0,
      assets: {
        total: assetsTotal.rows[0]?.n ?? 0,
        byKind: assetsByKind.rows.map((r) => ({ kind: r.kind, n: r.n })),
        recent: assetsRecent.rows.map((r) => ({
          id: r.id,
          kind: r.kind,
          value: r.value,
          firstSeen: r.first_seen,
          source: r.source,
        })),
      },
      events: {
        total: eventsTotal.rows[0]?.n ?? 0,
        byFamily: eventsByFamily.rows.map((r) => ({ family: r.family, n: r.n })),
        recent: eventsRecent.rows.map((r) => ({
          id: r.id,
          title: r.title,
          family: r.family,
          severity: r.severity,
          observedAt: r.observed_at,
        })),
      },
      claims: {
        total: claimsTotal.rows[0]?.n ?? 0,
        recent: claimsRecent.rows.map((r) => ({
          id: r.id,
          source: r.source,
          groupe: r.groupe,
          tlp: r.tlp,
          claimedAt: r.claimed_at,
        })),
      },
      exposure: exposure.rows.map((r) => ({ month: r.month, count: r.n })),
      // 180 jours : assez pour voir une campagne, assez court pour que le
      // regroupement reste lisible. Les groupes sont une lecture, pas une
      // fusion : rien n'est réécrit en base.
      corroboration: {
        resume: resume(groupes, conflits),
        groupes: groupes.slice(0, 20),
        desaccords: conflits.slice(0, 20),
      },
      // Même base de faits, autre question : est-ce que c'est nouveau, ou est-ce
      // qu'on la voit tout le temps ? 12 mois de recul, tendance sur 90 jours
      // contre les 90 précédents.
      historique: construireHistorique(groupes),
      // Droit de réponse : seules les rectifications publiées sont exposées
      // sur la fiche. Les demandes en cours restent dans l'outil d'instruction.
      rectifications,
    };
  });
}
