/**
 * Écritures idempotentes du référentiel SIRENE.
 *
 * Une seule porte d'écriture pour les vagues qui créent des organisations
 * identifiées par SIREN. Deux garde-fous :
 *   - dédoublonnage intra-lot par SIREN : `org_siren_unique_idx` ne tolère
 *     qu'une ligne par siren, un même siren répété dans un paquet serait
 *     silencieusement écarté par ON CONFLICT et fausserait les compteurs ;
 *   - `INSERT ... ON CONFLICT (siren) DO NOTHING` par paquets : rejouer un
 *     import ne crée jamais de doublon, et le complément du rowCount donne
 *     exactement le nombre de siren déjà présents.
 */
import { ingestQuery } from "../apps/api/src/db.js";
import { dedouillerParSiren } from "./sirene-commun.mts";

export type OrgSirene = {
	siren: string;
	nom: string;
	slug: string;
	kind: string;
	sector: string | null;
	naf: string | null;
	dept: string;
	city: string | null;
	lat: string | null;
	lon: string | null;
	effectifMin: number | null;
	entitySource: string;
};

export type BilanEcriture = {
	/** Lignes réellement insérées. */
	inserees: number;
	/** SIREN déjà en base (conflit) + doublons intra-lot écartés. */
	existantes: number;
	/** Doublons intra-lot écartés avant écriture. */
	doublons: number;
};

export async function ecrireOrgsSirene(
	lignes: readonly OrgSirene[],
	paquet = 500,
): Promise<BilanEcriture> {
	const { uniques, doublons } = dedouillerParSiren(lignes, (l) => l.siren);
	let inserees = 0;
	for (let d = 0; d < uniques.length; d += paquet) {
		const lot = uniques.slice(d, d + paquet);
		const valeurs: unknown[] = [];
		const tuples = lot.map((l, i) => {
			const b = i * 13;
			// Ordre des paramètres = ordre des colonnes.
			valeurs.push(
				l.nom, l.slug, l.kind, l.sector, l.naf, l.dept, l.city,
				l.lat, l.lon, l.effectifMin, l.siren, l.siren, l.entitySource,
			);
			return `($${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 5},$${b + 6},$${b + 7},$${b + 8},$${b + 9},$${b + 10},$${b + 11},$${b + 12},$${b + 13})`;
		});
		const r = await ingestQuery(
			`INSERT INTO org (name, slug, kind, sector, naf, dept, city, lat, lon, effectif_min, siren, entity_code, entity_source)
			 VALUES ${tuples.join(",")}
			 ON CONFLICT (siren) WHERE siren IS NOT NULL DO NOTHING`,
			valeurs,
		);
		inserees += r.rowCount ?? 0;
	}
	return { inserees, existantes: uniques.length - inserees + doublons, doublons };
}
