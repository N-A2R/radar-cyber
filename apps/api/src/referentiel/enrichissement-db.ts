/**
 * Accès base de l'enrichissement du référentiel.
 *
 * Les propositions sont calculées en dehors de toute transaction : un lot est
 * appliqué d'un seul tenant (provenance + colonne historique), avec un `WHERE`
 * qui garantit qu'une valeur déjà renseignée n'est jamais écrasée. La lecture
 * des organisations est paginée par clé sur `id` : les 1,67 M lignes ne sont
 * jamais chargées d'un coup.
 */

import type { PoolClient } from "pg";
import { ingestQuery, query, withTransaction } from "../db.js";
import {
	CHAMPS,
	couvertureVide,
	type Champ,
	type CouvertureAvant,
	type OrgEnrichissable,
	type Proposition,
	type Valeur,
} from "./enrichissement.js";

const VIDE: Record<Champ, string> = {
	domain: "(o.domain IS NULL OR btrim(o.domain) = '')",
	siren: "(o.siren IS NULL OR btrim(o.siren) = '')",
	secteur: "(o.sector IS NULL OR btrim(o.sector) = '')",
	geo: "(o.lat IS NULL OR o.lon IS NULL)",
};

/** Vocabulaire texte de la table de provenance 049 → champs de la couverture. */
const CHAMP_049: Record<string, Champ> = {
	domaine: "domain",
	siren: "siren",
	secteur: "secteur",
	geo: "geo",
};

function colonnes(): string {
	return `o.id, o.name, o.name_norm, o.domain, o.website, o.siren, o.naf,
	        o.sector, o.city, o.dept, o.lat, o.lon`;
}

export interface CritereLecture {
	champs: ReadonlySet<Champ>;
	apresId: number;
	limite: number;
	depts?: readonly string[];
	/** Seuil de salariés : ne lit que les organisations dont l'effectif connu l'atteint. */
	effectifMin?: number;
}

/** Lot d'organisations encore en défaut sur au moins un champ demandé. */
export async function lireOrganisations(critere: CritereLecture): Promise<OrgEnrichissable[]> {
	const conditions = [...critere.champs].map((champ) => VIDE[champ]);
	if (conditions.length === 0) return [];
	const params: unknown[] = [critere.apresId];
	// `org` est bitemporelle : seule la version courante (valid_to IS NULL)
	// doit être lue, jamais une version close.
	let sql = `SELECT ${colonnes()} FROM org o
	           WHERE o.id > $1 AND o.valid_to IS NULL AND (${conditions.join(" OR ")})`;
	if (critere.depts && critere.depts.length > 0) {
		params.push(critere.depts);
		sql += ` AND o.dept = ANY($${params.length}::text[])`;
	}
	if (critere.effectifMin !== undefined) {
		params.push(critere.effectifMin);
		sql += ` AND o.effectif_min >= $${params.length}`;
	}
	params.push(critere.limite);
	sql += ` ORDER BY o.id LIMIT $${params.length}`;
	const { rows } = await ingestQuery<OrgEnrichissable>(sql, params);
	return rows;
}

export interface CouvertureMesuree {
	total: number;
	avant: CouvertureAvant;
}

/** Couverture réelle des colonnes et des valeurs tracées, avant enrichissement. */
export async function mesurerCouverture(): Promise<CouvertureMesuree> {
	const { rows } = await query<Record<string, string>>(
		`SELECT count(*)::text AS total,
		        count(*) FILTER (WHERE o.domain IS NOT NULL AND btrim(o.domain) <> '')::text AS domain,
		        count(*) FILTER (WHERE o.siren IS NOT NULL AND btrim(o.siren) <> '')::text AS siren,
		        count(*) FILTER (WHERE o.sector IS NOT NULL AND btrim(o.sector) <> '')::text AS secteur,
		        count(*) FILTER (WHERE o.lat IS NOT NULL AND o.lon IS NOT NULL)::text AS geo
		   FROM org o
		  WHERE o.valid_to IS NULL`,
	);
	const avant = couvertureVide();
	const total = Number(rows[0]?.total ?? 0);
	for (const champ of CHAMPS) avant[champ].remplis = Number(rows[0]?.[champ] ?? 0);

	// Sur une base non encore migrée, la table de provenance n'existe pas :
	// c'est un état vide légitime, pas une erreur de mesure.
	const { rows: present } = await query<{ ok: boolean }>(
		"SELECT to_regclass('public.org_enrichissement') IS NOT NULL AS ok",
	);
	if (present[0]?.ok) {
		const { rows: traces } = await query<{ champ: string; n: string }>(
			"SELECT champ, count(*)::text AS n FROM org_enrichissement GROUP BY champ",
		);
		for (const t of traces) {
			// `code_postal` n'a pas de colonne `org` correspondante : il ne
			// compte dans aucune couverture de champ.
			const champ = CHAMP_049[t.champ];
			if (champ && avant[champ]) avant[champ].traces = Number(t.n);
		}
	}
	return { total, avant };
}

export interface ResultatApplication {
	valeursTracees: number;
	colonnesMisesAJour: number;
	/** Propositions écartées : valeur incomplète ou conflit d'unicité isolé. */
	lignesRejetees: number;
}

/** Valeur exploitable d'une proposition : la clé attendue existe et n'est pas vide. */
function valeurEcrivable(p: Proposition): Valeur | null {
	const v = p.valeur;
	if (p.champ === "domain") return typeof v.domaine === "string" && v.domaine.trim() ? v : null;
	if (p.champ === "siren") return typeof v.siren === "string" && v.siren.trim() ? v : null;
	if (p.champ === "secteur") return typeof v.secteur === "string" && v.secteur.trim() ? v : null;
	if (p.champ === "geo") {
		return typeof v.lat === "number" && typeof v.lon === "number" && Number.isFinite(v.lat) && Number.isFinite(v.lon)
			? v
			: null;
	}
	return null;
}

/**
 * Écrit la provenance d'une proposition acceptée dans `org_enrichissement`
 * (049), seule table de provenance, lue par les consommateurs du référentiel
 * (graphe SQL, campagnes, collecte d'exposition). Texte et `preuve` au contrat
 * 049 : `geo` porte « lat,lon », le code postal une ligne à part.
 * Garde stricte `<` : une confiance égale ou inférieure ne réécrit jamais.
 * Renvoie vrai si au moins une ligne a été acceptée.
 */
async function tracerProvenance(client: PoolClient, p: Proposition, valeur: Valeur): Promise<boolean> {
	const cibles: Array<{ champ: string; valeur: string }> = [];
	if (p.champ === "domain" && typeof valeur.domaine === "string") {
		cibles.push({ champ: "domaine", valeur: valeur.domaine });
	} else if (p.champ === "siren" && typeof valeur.siren === "string") {
		cibles.push({ champ: "siren", valeur: valeur.siren });
	} else if (p.champ === "secteur" && typeof valeur.secteur === "string") {
		cibles.push({ champ: "secteur", valeur: valeur.secteur });
	} else if (p.champ === "geo") {
		if (typeof valeur.lat === "number" && typeof valeur.lon === "number") {
			cibles.push({ champ: "geo", valeur: `${valeur.lat},${valeur.lon}` });
		}
		if (typeof valeur.codePostal === "string") cibles.push({ champ: "code_postal", valeur: valeur.codePostal });
	}
	if (cibles.length === 0) return false;
	// `collecte-services-web` lit `preuve->>'statut'` : on garde la clé attendue.
	const preuve: Valeur = { ...p.details, ...(typeof p.details.codeHttp === "number" ? { statut: p.details.codeHttp } : {}) };
	let accepte = false;
	for (const c of cibles) {
		// `SELECT ... FROM org WHERE valid_to IS NULL` : aucune provenance n'est
		// attachée à une version close, et un org courant se comporte comme avant.
		const r = await client.query(
			`INSERT INTO org_enrichissement (org_id, champ, valeur, source, confiance, preuve)
			 SELECT o.id, $2, $3, $4, $5, $6::jsonb FROM org o
			  WHERE o.id = $1 AND o.valid_to IS NULL
			 ON CONFLICT (org_id, champ) DO UPDATE
			   SET valeur = EXCLUDED.valeur, source = EXCLUDED.source,
			       confiance = EXCLUDED.confiance, preuve = EXCLUDED.preuve, verifie_at = now()
			 WHERE org_enrichissement.confiance < EXCLUDED.confiance`,
			[p.orgId, c.champ, c.valeur, p.source, p.confiance, JSON.stringify(preuve)],
		);
		if ((r.rowCount ?? 0) > 0) accepte = true;
	}
	return accepte;
}

/**
 * Applique un lot dans une transaction, chaque proposition isolée par un
 * SAVEPOINT : un conflit d'unicité (SIREN déjà attribué, ...) rejette la ligne
 * fautive et compte, sans annuler les 499 autres. La provenance n'est écrite
 * que si elle est STRICTEMENT meilleure (rejouer ne réécrit rien), et la
 * colonne historique n'est touchée que si la provenance vient d'être acceptée :
 * valeur tracée et colonne ne peuvent pas diverger. Une colonne déjà renseignée
 * n'est jamais écrasée, y compris lat/lon séparément.
 */
export async function appliquerLot(propositions: readonly Proposition[]): Promise<ResultatApplication> {
	const resultat: ResultatApplication = { valeursTracees: 0, colonnesMisesAJour: 0, lignesRejetees: 0 };
	if (propositions.length === 0) return resultat;
	return withTransaction(async (client) => {
		for (const p of propositions) {
			const valeur = valeurEcrivable(p);
			if (!valeur) {
				resultat.lignesRejetees++;
				continue;
			}
			await client.query("SAVEPOINT proposition");
			try {
				const accepte = await tracerProvenance(client, p, valeur);
				if (accepte) {
					resultat.valeursTracees++;
					let r;
					if (p.champ === "domain") {
						r = await client.query(
							`UPDATE org SET domain = $2
							  WHERE id = $1 AND valid_to IS NULL AND (domain IS NULL OR btrim(domain) = '')`,
							[p.orgId, valeur.domaine],
						);
					} else if (p.champ === "siren") {
						r = await client.query(
							`UPDATE org SET siren = $2
							  WHERE id = $1 AND valid_to IS NULL AND (siren IS NULL OR btrim(siren) = '')`,
							[p.orgId, valeur.siren],
						);
					} else if (p.champ === "secteur") {
						r = await client.query(
							`UPDATE org SET sector = $2, naf = COALESCE(naf, $3)
							  WHERE id = $1 AND valid_to IS NULL AND (sector IS NULL OR btrim(sector) = '')`,
							[p.orgId, valeur.secteur, typeof valeur.naf === "string" ? valeur.naf : null],
						);
					} else {
						const commune = typeof valeur.commune === "string" ? valeur.commune : null;
						r = await client.query(
							`UPDATE org SET lat = COALESCE(lat, $2), lon = COALESCE(lon, $3), geo_source = COALESCE(geo_source, $4)
							  WHERE id = $1 AND valid_to IS NULL AND (lat IS NULL OR lon IS NULL)`,
							[p.orgId, valeur.lat, valeur.lon, `code-postal:${commune ?? "inconnu"}`],
						);
					}
					if ((r.rowCount ?? 0) > 0) resultat.colonnesMisesAJour++;
				}
				await client.query("RELEASE SAVEPOINT proposition");
			} catch {
				// Un conflit d'unicité (org_siren_unique_idx, ...) ne doit pas
				// annuler le lot : on revient au point de reprise et on compte.
				await client.query("ROLLBACK TO SAVEPOINT proposition");
				resultat.lignesRejetees++;
			}
		}
		return resultat;
	});
}
