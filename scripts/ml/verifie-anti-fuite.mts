/**
 * Contre-épreuve anti-fuite des exports NDJSON du pipeline ML.
 *
 * Relit les fichiers produits dans out/ml (ou les chemins passés en
 * arguments) et vérifie, par fichier puis transversalement, qu'un même
 * groupe (domaine racine, par exemple) ne traverse ni la frontière de
 * classe géographique (NA / hors-NA) ni la frontière de split
 * (train / eval). Vérifie aussi que la part de NA mesurée est dans la
 * tolérance de la part visée.
 *
 * Usage :
 *   tsx scripts/ml/verifie-anti-fuite.mts [fichiers ou répertoires...]
 *        [--part-na 0.3] [--strict]
 *
 * Codes de sortie : 0 = aucune fuite (et ratio dans la tolérance si
 * --strict), 1 = fuite ou ligne malformée, 2 = ratio hors tolérance
 * avec --strict, ou erreur d'usage (aucun fichier, argument invalide).
 */
import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import {
	verifierAntiFuite,
	type Geography,
	type LigneControle,
	type Split,
} from "./lib/dataset.js";

const PART_NA_DEFAUT = 0.3;
const TOLERANCE = 0.02;
const MAX_EXEMPLES = 20;

const AIDE = `Usage : tsx scripts/ml/verifie-anti-fuite.mts [chemins...] [--part-na <0..1>] [--strict]

Sans chemin, lit les fichiers *.ndjson de out/ml.
Chaque chemin peut être un fichier NDJSON ou un répertoire (ses *.ndjson).
--part-na   part NA visée (défaut ${PART_NA_DEFAUT}), tolérance ±${TOLERANCE}
--strict    échoue (code 2) si le ratio mesuré sort de la tolérance
Codes : 0 aucune fuite, 1 fuite ou ligne malformée, 2 ratio hors tolérance (--strict) ou usage invalide.`;

// --- Arguments -------------------------------------------------------------

type Options = { chemins: string[]; partNA: number; strict: boolean };

function analyserArguments(argv: string[]): Options | null {
	const chemins: string[] = [];
	let partNA = PART_NA_DEFAUT;
	let strict = false;
	let finOptions = false;
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i] as string;
		if (!finOptions && arg === "--") {
			finOptions = true;
		} else if (!finOptions && (arg === "-h" || arg === "--help")) {
			console.log(AIDE);
			process.exit(0);
		} else if (!finOptions && arg === "--strict") {
			strict = true;
		} else if (!finOptions && (arg === "--part-na" || arg.startsWith("--part-na="))) {
			const valeur = arg.startsWith("--part-na=") ? arg.slice("--part-na=".length) : argv[++i];
			const nombre = Number(valeur);
			if (valeur === undefined || !(nombre > 0 && nombre < 1)) {
				console.error(`Erreur : --part-na doit être un nombre strictement entre 0 et 1 (reçu : ${valeur ?? "rien"}).`);
				return null;
			}
			partNA = nombre;
		} else if (!finOptions && arg.startsWith("-")) {
			console.error(`Erreur : option inconnue ${arg}.`);
			return null;
		} else {
			chemins.push(arg);
		}
	}
	return { chemins, partNA, strict };
}

/** Développe fichiers et répertoires en liste triée de fichiers NDJSON. */
async function resoudreFichiers(
	chemins: string[],
	erreurs: string[],
): Promise<string[]> {
	const fichiers: string[] = [];
	const sources = chemins.length > 0 ? chemins : ["out/ml"];
	for (const source of sources) {
		let infos;
		try {
			infos = await stat(source);
		} catch {
			erreurs.push(`chemin introuvable : ${source}`);
			continue;
		}
		if (infos.isDirectory()) {
			const entrees = (await readdir(source))
				.filter((nom) => nom.endsWith(".ndjson"))
				.sort()
				.map((nom) => join(source, nom));
			if (entrees.length === 0) erreurs.push(`aucun fichier .ndjson dans ${source}`);
			fichiers.push(...entrees);
		} else {
			fichiers.push(source);
		}
	}
	return fichiers;
}

// --- Lecture d'un fichier --------------------------------------------------

type StatsFichier = {
	chemin: string;
	lignes: number;
	avecSplit: number;
	avecGeographie: number;
	na: number;
	horsNA: number;
	controles: LigneControle[];
};

function estGeographie(valeur: unknown): valeur is Geography {
	return valeur === "NA" || valeur === "HORS_NA";
}

function estSplit(valeur: unknown): valeur is Split {
	return valeur === "train" || valeur === "eval";
}

/**
 * Clé de groupe d'une ligne : `groupe` s'il est fourni, sinon le domaine
 * racine (`domaine:<racine>`, exports d'exposition), sinon l'organisation
 * (`org:<id>`). Null si aucun des trois n'est exploitable.
 */
function groupeDe(ligne: Record<string, unknown>): string | null {
	if (typeof ligne.groupe === "string" && ligne.groupe !== "") {
		return ligne.groupe;
	}
	if (typeof ligne.domaine_racine === "string" && ligne.domaine_racine !== "") {
		return `domaine:${ligne.domaine_racine}`;
	}
	const org = ligne.org_id;
	if (
		(typeof org === "number" && Number.isFinite(org)) ||
		(typeof org === "string" && org !== "")
	) {
		return `org:${org}`;
	}
	return null;
}

async function lireFichier(
	chemin: string,
	erreursLignes: string[],
	classes: Map<string, Set<Geography>>,
	splits: Map<string, Set<Split>>,
	groupes: Set<string>,
): Promise<StatsFichier> {
	const stats: StatsFichier = {
		chemin,
		lignes: 0,
		avecSplit: 0,
		avecGeographie: 0,
		na: 0,
		horsNA: 0,
		controles: [],
	};
	const rl = createInterface({
		input: createReadStream(chemin, { encoding: "utf8" }),
		crlfDelay: Infinity,
	});
	let numero = 0;
	for await (const ligneBrute of rl) {
		numero += 1;
		if (ligneBrute.trim() === "") continue;
		stats.lignes += 1;
		let objet: unknown;
		try {
			objet = JSON.parse(ligneBrute);
		} catch {
			erreursLignes.push(`${chemin}:${numero} : JSON invalide`);
			continue;
		}
		if (typeof objet !== "object" || objet === null) {
			erreursLignes.push(`${chemin}:${numero} : ligne JSON qui n'est pas un objet`);
			continue;
		}
		const ligne = objet as Record<string, unknown>;
		const groupe = groupeDe(ligne);
		if (groupe === null) {
			erreursLignes.push(
				`${chemin}:${numero} : aucun groupe exploitable (« groupe », « domaine_racine » ou « org_id »)`,
			);
			continue;
		}
		let geo: Geography | null = null;
		if (ligne.geographie !== undefined) {
			if (!estGeographie(ligne.geographie)) {
				erreursLignes.push(`${chemin}:${numero} : geographie invalide (${JSON.stringify(ligne.geographie)})`);
				continue;
			}
			geo = ligne.geographie;
		}
		let split: Split | null = null;
		if (ligne.split !== undefined) {
			if (!estSplit(ligne.split)) {
				erreursLignes.push(`${chemin}:${numero} : split invalide (${JSON.stringify(ligne.split)})`);
				continue;
			}
			split = ligne.split;
		}

		if (geo !== null) stats.avecGeographie += 1;
		// Le ratio ne se mesure que sur le jeu ML équilibré : lignes
		// portant un split (les exports d'exposition n'en ont pas).
		if (split !== null) {
			stats.avecSplit += 1;
			if (geo === "NA") stats.na += 1;
			else if (geo === "HORS_NA") stats.horsNA += 1;
		}
		// verifierAntiFuite exige classe et split : il ne reçoit que les
		// lignes qui portent les deux ; le contrôle transversal ci-dessous
		// couvre les lignes partielles.
		if (geo !== null && split !== null) {
			stats.controles.push({ groupe, geographie: geo, split });
		}

		groupes.add(groupe);
		if (geo !== null) {
			const s = classes.get(groupe) ?? new Set<Geography>();
			s.add(geo);
			classes.set(groupe, s);
		}
		if (split !== null) {
			const s = splits.get(groupe) ?? new Set<Split>();
			s.add(split);
			splits.set(groupe, s);
		}
	}
	return stats;
}

// --- Résumé ----------------------------------------------------------------

/** « a, b, c » tronqué après MAX_EXEMPLES éléments, avec le reliquat counté. */
function lister(groupes: string[]): string {
	const exemples = groupes.slice(0, MAX_EXEMPLES).join(", ");
	const reliquat = groupes.length - MAX_EXEMPLES;
	return reliquat > 0 ? `${exemples}, … et ${reliquat} autre(s)` : exemples;
}

async function main(argv: string[]): Promise<number> {
	const options = analyserArguments(argv);
	if (options === null) {
		console.error(AIDE);
		return 2;
	}

	const erreursChemin: string[] = [];
	const fichiers = await resoudreFichiers(options.chemins, erreursChemin);
	if (fichiers.length === 0) {
		for (const erreur of erreursChemin) console.error(`Erreur : ${erreur}.`);
		console.error("Aucun fichier NDJSON à contrôler.");
		return 2;
	}

	const erreursLignes: string[] = [];
	const classes = new Map<string, Set<Geography>>();
	const splits = new Map<string, Set<Split>>();
	const groupes = new Set<string>();

	const statsParFichier: StatsFichier[] = [];
	for (const chemin of fichiers) {
		statsParFichier.push(
			await lireFichier(chemin, erreursLignes, classes, splits, groupes),
		);
	}

	// Par fichier : contre-épreuve du contrat sur les lignes complètes.
	const fuitesParFichier: string[] = [];
	for (const stats of statsParFichier) {
		const rapport = verifierAntiFuite(stats.controles);
		if (rapport.fuitesGeographie.length > 0) {
			fuitesParFichier.push(
				`${stats.chemin} : groupe(s) en NA et hors-NA : ${lister(rapport.fuitesGeographie)}`,
			);
		}
		if (rapport.fuitesSplit.length > 0) {
			fuitesParFichier.push(
				`${stats.chemin} : groupe(s) en train et en eval : ${lister(rapport.fuitesSplit)}`,
			);
		}
		if (rapport.groupesDupliques.length > 0) {
			fuitesParFichier.push(
				`${stats.chemin} : groupe(s) présent(s) plus d'une fois : ${lister(rapport.groupesDupliques)}`,
			);
		}
	}

	// Transversal : un groupe, une classe, un split.
	const fuitesGeoTransversales = [...classes]
		.filter(([, s]) => s.size > 1)
		.map(([g]) => g)
		.sort();
	const fuitesSplitTransversales = [...splits]
		.filter(([, s]) => s.size > 1)
		.map(([g]) => g)
		.sort();
	// Ratio de classe mesurable sur les lignes portant « geographie » et « split ».
	const lignesNA = statsParFichier.reduce((n, s) => n + s.na, 0);
	const lignesHorsNA = statsParFichier.reduce((n, s) => n + s.horsNA, 0);
	const totalGeo = lignesNA + lignesHorsNA;
	const partMesuree = totalGeo > 0 ? lignesNA / totalGeo : null;
	const ecart =
		partMesuree !== null ? Math.abs(partMesuree - options.partNA) : null;
	const ratioHorsTolerance = ecart !== null && ecart > TOLERANCE;

	// --- Résumé lisible ---
	console.log(`Fichiers lus (${fichiers.length}) :`);
	let totalLignes = 0;
	for (const stats of statsParFichier) {
		totalLignes += stats.lignes;
		console.log(
			`  ${stats.chemin} : ${stats.lignes} ligne(s), ${stats.avecSplit} avec split, ${stats.avecGeographie} avec géographie`,
		);
	}
	console.log(`Total : ${totalLignes} ligne(s), ${groupes.size} groupe(s) distinct(s).`);

	if (partMesuree === null) {
		console.log(
			`Ratio NA : non mesurable (aucune ligne avec « geographie » et « split »), part visée ${options.partNA.toFixed(2)}.`,
		);
	} else {
		const signe = ecart !== null && ecart <= TOLERANCE ? "dans la tolérance" : "HORS tolérance";
		console.log(
			`Ratio NA mesuré : ${partMesuree.toFixed(3)} (${lignesNA} NA / ${lignesHorsNA} hors-NA) pour une cible de ${options.partNA.toFixed(2)} ±${TOLERANCE} : ${signe}.`,
		);
	}

	const fuites: string[] = [
		...fuitesParFichier,
		...(fuitesGeoTransversales.length > 0
			? [`Transversal : groupe(s) en NA et hors-NA : ${lister(fuitesGeoTransversales)}`]
			: []),
		...(fuitesSplitTransversales.length > 0
			? [`Transversal : groupe(s) en train et en eval : ${lister(fuitesSplitTransversales)}`]
			: []),
	];
	if (erreursChemin.length > 0) {
		fuites.push(...erreursChemin.map((e) => `Chemin : ${e}`));
	}
	if (erreursLignes.length > 0) {
		fuites.push(...erreursLignes.map((e) => `Ligne malformée : ${e}`));
	}

	if (fuites.length > 0) {
		console.log(`Fuites détectées (${fuites.length}) :`);
		for (const fuite of fuites) console.log(`  - ${fuite}`);
		console.log("Résultat : FUITE(S) DÉTECTÉE(S) — le jeu ne doit pas être entraîné.");
		return 1;
	}

	if (ratioHorsTolerance) {
		console.log(
			options.strict
				? "Résultat : aucune fuite, mais ratio hors tolérance en mode --strict."
				: "Résultat : aucune fuite (avertissement : ratio hors tolérance, ignoré sans --strict).",
		);
		return options.strict ? 2 : 0;
	}

	console.log(
		partMesuree === null
			? "Résultat : aucune fuite (ratio NA non mesurable)."
			: "Résultat : aucune fuite, ratio dans la tolérance.",
	);
	return 0;
}

process.exitCode = await main(process.argv.slice(2));
