/**
 * Contrat du pipeline ML : échantillonnage reproductible, rééquilibrage
 * géographique Nouvelle-Aquitaine / hors-NA, découpage par groupe et
 * contre-épreuve anti-fuite.
 *
 * Module pur : aucune base, aucun état, aucun aléa non seedé. L'ordre est
 * déterminé par SHA-256(seed, clé) : deux exécutions avec la même seed et les
 * mêmes entrées produisent exactement les mêmes lignes.
 */
import { createHash } from "node:crypto";
import { isNaDepartment } from "../../../apps/api/src/leaks/by-domain.js";

export type Geography = "NA" | "HORS_NA";
export type Split = "train" | "eval";

/** Classe géographique d'un département, ou null si inconnu (ligne écartée). */
export function geographie(
	departement: string | null | undefined,
): Geography | null {
	if (!departement) return null;
	return isNaDepartment(departement) ? "NA" : "HORS_NA";
}

/** Empreinte stable d'une valeur pour une seed donnée (hex 64). */
export function empreinte(seed: string, valeur: string): string {
	return createHash("sha256").update(`${seed}\u0000${valeur}`).digest("hex");
}

function ordonner<T>(
	lignes: readonly T[],
	seed: string,
	cle: (ligne: T) => string,
): T[] {
	return [...lignes].sort((a, b) => {
		const ka = cle(a);
		const kb = cle(b);
		const ha = empreinte(seed, ka);
		const hb = empreinte(seed, kb);
		if (ha !== hb) return ha < hb ? -1 : 1;
		return ka < kb ? -1 : ka > kb ? 1 : 0;
	});
}

export type EquilibrageOptions<T> = {
	lignes: readonly T[];
	seed: string;
	/** Part visée de la classe NA, strictement entre 0 et 1 (ex. 0.3). */
	partNA: number;
	cle: (ligne: T) => string;
	geographie: (ligne: T) => Geography | null;
};

export type EquilibrageResultat<T> = {
	lignes: T[];
	disponibles: Record<Geography, number>;
	retenues: Record<Geography, number>;
	/** Part NA réellement atteinte (peut différer de la cible si le stock manque). */
	partNA: number;
	partNAVisee: number;
};

/**
 * Rééquilibre deux classes en gardant la classe minoritaire en entier et en
 * sous-échantillonnant la majoritaire pour atteindre `partNA`.
 *
 * Si une classe est absente, aucun équilibrage n'est possible : toutes les
 * lignes sont rendues et `partNA` vaut 0 ou 1, ce que le manifeste signale.
 */
export function equilibrer<T>(
	options: EquilibrageOptions<T>,
): EquilibrageResultat<T> {
	const { lignes, seed, partNA, cle, geographie: classe } = options;
	if (!(partNA > 0 && partNA < 1)) {
		throw new Error("partNA doit être strictement entre 0 et 1");
	}

	const parClasse: Record<Geography, T[]> = { NA: [], HORS_NA: [] };
	for (const ligne of lignes) {
		const geo = classe(ligne);
		if (geo !== null) parClasse[geo].push(ligne);
	}
	const na = ordonner(parClasse.NA, seed, cle);
	const hors = ordonner(parClasse.HORS_NA, seed, cle);

	const disponibles: Record<Geography, number> = {
		NA: na.length,
		HORS_NA: hors.length,
	};

	if (na.length === 0 || hors.length === 0) {
		const gardees = [...na, ...hors];
		return {
			lignes: gardees,
			disponibles,
			retenues: { NA: na.length, HORS_NA: hors.length },
			partNA: gardees.length === 0 ? 0 : na.length / gardees.length,
			partNAVisee: partNA,
		};
	}

	const ratio = partNA / (1 - partNA);
	const cibleNA = Math.round(hors.length * ratio);
	let gardeNA: number;
	let gardeHors: number;
	if (cibleNA <= na.length) {
		gardeNA = cibleNA;
		gardeHors = hors.length;
	} else {
		gardeNA = na.length;
		gardeHors = Math.min(hors.length, Math.round(na.length / ratio));
	}

	const gardees = [...na.slice(0, gardeNA), ...hors.slice(0, gardeHors)];
	return {
		lignes: gardees,
		disponibles,
		retenues: { NA: gardeNA, HORS_NA: gardeHors },
		partNA: gardees.length === 0 ? 0 : gardeNA / gardees.length,
		partNAVisee: partNA,
	};
}

/**
 * Une ligne par groupe : les lignes sont ordonnées par empreinte et la
 * première occurrence d'un groupe est gardée. Empêche qu'une même entité
 * (domaine racine, par exemple) entre deux fois dans le jeu exporté.
 */
export function dedupliquerParGroupe<T>(
	lignes: readonly T[],
	seed: string,
	groupe: (ligne: T) => string,
): T[] {
	const vus = new Set<string>();
	const gardees: T[] = [];
	for (const ligne of ordonner(lignes, seed, groupe)) {
		const cle = groupe(ligne);
		if (vus.has(cle)) continue;
		vus.add(cle);
		gardees.push(ligne);
	}
	return gardees;
}

/** Découpage déterministe d'un groupe : jamais deux splits pour un groupe. */
export function splitDe(
	groupe: string,
	seed: string,
	partEval = 0.2,
): Split {
	if (!(partEval >= 0 && partEval <= 1)) {
		throw new Error("partEval doit être entre 0 et 1");
	}
	const h = empreinte(`${seed}:split`, groupe);
	const valeur = Number.parseInt(h.slice(0, 13), 16) / 2 ** 52;
	return valeur < partEval ? "eval" : "train";
}

export type LigneControle = {
	groupe: string;
	geographie: Geography;
	split: Split;
};

export type RapportAntiFuite = {
	ok: boolean;
	/** Groupes présents à la fois en NA et hors-NA. */
	fuitesGeographie: string[];
	/** Groupes présents à la fois en train et en eval. */
	fuitesSplit: string[];
	/** Groupes présents plus d'une fois (doublon non dédupliqué). */
	groupesDupliques: string[];
};

/**
 * Contre-épreuve anti-fuite : un groupe ne doit traverser ni la frontière de
 * classe ni la frontière de split, sinon le modèle apprend l'identité de
 * l'entité au lieu du signal.
 */
export function verifierAntiFuite(
	lignes: readonly LigneControle[],
): RapportAntiFuite {
	const geos = new Map<string, Set<Geography>>();
	const splits = new Map<string, Set<Split>>();
	const comptes = new Map<string, number>();
	for (const ligne of lignes) {
		comptes.set(ligne.groupe, (comptes.get(ligne.groupe) ?? 0) + 1);
		const g = geos.get(ligne.groupe) ?? new Set<Geography>();
		g.add(ligne.geographie);
		geos.set(ligne.groupe, g);
		const s = splits.get(ligne.groupe) ?? new Set<Split>();
		s.add(ligne.split);
		splits.set(ligne.groupe, s);
	}
	const fuitesGeographie = [...geos]
		.filter(([, valeurs]) => valeurs.size > 1)
		.map(([groupe]) => groupe)
		.sort();
	const fuitesSplit = [...splits]
		.filter(([, valeurs]) => valeurs.size > 1)
		.map(([groupe]) => groupe)
		.sort();
	const groupesDupliques = [...comptes]
		.filter(([, n]) => n > 1)
		.map(([groupe]) => groupe)
		.sort();
	return {
		ok:
			fuitesGeographie.length === 0 &&
			fuitesSplit.length === 0 &&
			groupesDupliques.length === 0,
		fuitesGeographie,
		fuitesSplit,
		groupesDupliques,
	};
}
