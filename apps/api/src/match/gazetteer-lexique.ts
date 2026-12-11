/**
 * Helpers lexicaux purs du gazetteer : normalisation, jetons d'alias, mots
 * génériques, particules et savoir géographique de départage. Aucun accès à
 * l'index ni à la base — extraits de `gazetteer.ts` à comportement constant.
 */
import type { GazetteerOrg, GazetteerRow } from "./gazetteer.js";
import { MOTS_GENERIQUES, MOTS_GENERIQUES_ENTREPRISE } from "./generique.js";
import { normalizeNom } from "./normalisation.js";

/** Normalisation alignée sur `match/core.ts` : mêmes jetons des deux côtés. */
export function normaliser(texte: string): string[] {
	const propre = normalizeNom(texte);
	return propre === "" ? [] : propre.split(" ");
}

/**
 * Jetons de l'alias : lus de la colonne générée en base, recalculés seulement
 * pour les lignes fabriquées en mémoire (tests, bench). Le cas vide est traité
 * ici pour garder le contrat de `normaliser` (`[]`, pas `[""]`).
 */
export function jetonsAlias(row: GazetteerRow): string[] {
	const cle = row.nom_normalise ?? normaliser(row.alias).join(" ");
	return cle === "" ? [] : cle.split(" ");
}

/**
 * Mots génériques : un seul jeu, jamais muté (consulté en `.has` seulement),
 * partagé sous ses deux anciens noms.
 */
export const jeuMotsGeneriques = new Set<string>([...MOTS_GENERIQUES, ...MOTS_GENERIQUES_ENTREPRISE]);
export const GENERIQUES = jeuMotsGeneriques;

/**
 * Particules qui ne portent aucun sens et ne servent qu'à joindre.
 *
 * « SDIS LANDES » est au référentiel ; la presse écrit « SDIS des Landes ».
 * Sans cette liste, la fenêtre de jetons était « sdis des landes » et ne
 * frappait jamais l'alias « sdis landes » — un incident régional parfaitement
 * identifiable restait donc non rattaché.
 */
export const PARTICULES: Record<string, true> = {
	de: true, des: true, du: true, la: true, le: true, les: true, l: true,
	d: true, et: true, en: true, sur: true, aux: true, au: true,
};

/** Départements de Nouvelle-Aquitaine, pour départager deux homonymes. */
const DEPARTEMENTS: Readonly<Record<string, string>> = {
	charente: "16",
	"charente-maritime": "17",
	correze: "19",
	creuse: "23",
	dordogne: "24",
	gironde: "33",
	landes: "40",
	"lot-et-garonne": "47",
	"pyrenees-atlantiques": "64",
	vienne: "86",
	"haute-vienne": "87",
	"deux-sevres": "79",
};

/** Les clés d'alias qui sont des noms de département (normalisés, tirets → espaces). */
export const CLES_DEPARTEMENTS: ReadonlySet<string> = new Set(
	Object.keys(DEPARTEMENTS).map((k) => k.replace(/-/g, " ")),
);

/**
 * Le texte place-t-il l'organisation hors de chez elle ?
 *
 * Le savoir géographique vient des données : un département ou une ville
 * étrangère citée juste après le nom de l'organisation, alors que ce n'est ni
 * son département ni sa commune. Formulation volontairement étroite — on ne
 * écarte que ce qui est explicitement situé ailleurs.
 */
const LIEUX_ETRANGERS = [
	"ohio", "senegal", "canada", "belgique", "suisse", "luxembourg", "espagne",
	"allemagne", "italie", "royaume uni", "etats unis", "usa", "chine", "japon",
	"maroc", "tunisie", "algerie", "quebec", "etats unis d amerique",
];

export function contreditLeLieu(org: GazetteerOrg, jetons: readonly string[], alias: string): boolean {
	const texte = jetons.join(" ");
	// Position de l'alias qui a fait la correspondance : c'est là qu'est le nom.
	const motsAlias = normaliser(alias);
	if (motsAlias.length === 0) return false;
	let position = -1;
	for (let i = 0; i + motsAlias.length <= jetons.length; i++) {
		if (jetons.slice(i, i + motsAlias.length).join(" ") === motsAlias.join(" ")) {
			position = i;
			break;
		}
	}
	if (position < 0) return false;
	for (const lieu of LIEUX_ETRANGERS) {
		const dansTexte = texte.includes(lieu);
		if (!dansTexte) continue;
		// Le lieu doit suivre ou précéder immédiatement le nom, dans une fenêtre
		// courte. Une mention à l'autre bout du paragraphe ne dit rien.
		const iLieu = jetons.findIndex((j) => lieu.split(" ").includes(j));
		if (iLieu < 0) continue;
		const distance = Math.abs(iLieu - (position + motsAlias.length - 1));
		if (distance <= 3) return true;
	}
	return false;
}

export function departementsCites(jetons: readonly string[]): Set<string> {
	const cites = new Set<string>();
	const texte = jetons.join(" ");
	for (const [nom, code] of Object.entries(DEPARTEMENTS)) {
		if (texte.includes(nom)) cites.add(code);
	}
	return cites;
}
