/**
 * Audit qualité des exports NDJSON ML : couverture par champ, détection
 * des features constantes (variance nulle), audit d'étiquette
 * (dérivation géographique, distribution `expose`), audit de groupes
 * (doublons et fuites train/eval ou NA/hors-NA) et ratio de classe.
 *
 * Lecture seule : aucune base, aucune écriture disque, même avec
 * `--json` (le rapport part sur stdout uniquement).
 *
 * Usage : tsx scripts/ml/qualite-donnees.mts [chemins...] [--json]
 *         [--part-na 0.3]
 *         (chemins = fichiers NDJSON ou répertoires ; défaut : out/ml)
 *
 * Codes de sortie : 0 aucune erreur dure ; 2 erreur dure (doublon ou
 * fuite de groupe, ligne JSON invalide) ; 3 fichier introuvable ou
 * illisible. Les constantes, l'étiquette dérivable et l'écart de ratio
 * sont des avertissements, pas des échecs.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

/** Tolérance admise entre part NA mesurée et part cible (`--part-na`). */
const TOLERANCE_PART_NA = 0.02;
/** Champs candidats pour identifier le groupe d'une ligne, par priorité. */
const CHAMPS_GROUPE = ["groupe", "slug", "org_id"];
/** Nombre d'exemples détaillés conservés dans le rapport par catégorie. */
const MAX_EXEMPLES = 10;

type Options = { chemins: string[]; json: boolean; partNa: number };

type CouvertureChamp = {
	non_null: number;
	non_zero: number | null;
	distincts: number;
	min: number | null;
	max: number | null;
	constante: boolean;
	valeur_constante?: string;
};

type RapportFichier = {
	chemin: string;
	lignes: number;
	lignes_invalides: number;
	champs: Record<string, CouvertureChamp>;
	etiquette: {
		derivable_du_departement: boolean | null;
		detail: string;
		departements_distincts: number;
		departements_purs: number;
		departements_mixtes: string[];
		expose_par_classe: Record<string, { true: number; false: number; autre: number; total: number }>;
	};
	groupes: {
		champ: string | null;
		distincts: number;
		lignes_avec_groupe: number;
		lignes_sans_groupe: number;
		doublons: { groupe: string; lignes: number }[];
		a_cheval_split: string[];
		a_cheval_geographie: string[];
	};
	ratio_classe: {
		lignes_avec_split: number;
		na: number;
		part_na_mesuree: number | null;
		part_na_cible: number;
		tolerance: number;
		ecart: number | null;
		conforme: boolean | null;
	};
	avertissements: string[];
	erreurs_dures: string[];
};

type ErreurFichier = { chemin: string; message: string };

/** Résume une valeur pour affichage (tronquée, jamais un tableau entier). */
function formaterValeur(valeur: unknown): string {
	if (Array.isArray(valeur)) return `[${valeur.length} élément(s)]`;
	if (valeur !== null && typeof valeur === "object") return "{objet}";
	const texte = valeur === null ? "null" : String(valeur);
	return texte.length > 80 ? `${texte.slice(0, 77)}…` : texte;
}

/** Pourcentage entier ou « — » si le dénominateur est nul. */
function pourcentage(numerateur: number, denominateur: number): string {
	return denominateur === 0 ? "—" : `${Math.round((numerateur / denominateur) * 1000) / 10} %`;
}

/** Clé de distinct : type + valeur sérialisée (1 ≠ "1", [] ≠ null). */
function cleDistinct(valeur: unknown): string {
	return `${typeof valeur}:${JSON.stringify(valeur)}`;
}

/**
 * Parse les arguments CLI. Lève une erreur explicite sur argument
 * inconnu ou `--part-na` invalide (pas de valeur silencieusement fausse).
 */
function analyserArguments(argv: string[]): Options {
	const chemins: string[] = [];
	let json = false;
	let partNa = 0.3;
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === undefined) continue;
		if (arg === "--json") {
			json = true;
		} else if (arg === "--part-na" || arg.startsWith("--part-na=")) {
			const valeur = arg.startsWith("--part-na=") ? arg.slice("--part-na=".length) : argv[i + 1];
			if (valeur === undefined) throw new Error("argument --part-na sans valeur");
			if (arg === "--part-na") i += 1;
			partNa = Number(valeur);
			if (!Number.isFinite(partNa) || partNa < 0 || partNa > 1) {
				throw new Error(`--part-na invalide : ${valeur} (attendu un nombre entre 0 et 1)`);
			}
		} else if (arg === "--help" || arg === "-h") {
			console.log(
				"Usage : tsx scripts/ml/qualite-donnees.mts [chemins...] [--json] [--part-na 0.3]\n" +
					"  chemins : fichiers NDJSON ou répertoires (défaut : out/ml)\n" +
					"  --json : rapport JSON sur stdout uniquement, aucune écriture disque\n" +
					"  codes : 0 ok, 2 erreur dure (doublon/fuite de groupe), 3 fichier introuvable/illisible",
			);
			process.exit(0);
		} else if (arg.startsWith("-")) {
			throw new Error(`argument inconnu : ${arg}`);
		} else {
			chemins.push(arg);
		}
	}
	return { chemins: chemins.length === 0 ? ["out/ml"] : chemins, json, partNa };
}

/**
 * Résout les chemins en fichiers NDJSON : un répertoire est étendu à ses
 * `*.ndjson` triés (non récursif). Renvoie aussi les chemins introuvables
 * ou sans fichier, qui vaudront un code 3.
 */
function resoudreFichiers(
	chemins: string[],
): { fichiers: string[]; erreurs: ErreurFichier[] } {
	const fichiers: string[] = [];
	const erreurs: ErreurFichier[] = [];
	for (const chemin of chemins) {
		let stats;
		try {
			stats = statSync(chemin);
		} catch {
			erreurs.push({ chemin, message: "introuvable" });
			continue;
		}
		if (stats.isDirectory()) {
			let entrees: string[];
			try {
				entrees = readdirSync(chemin).filter((nom) => nom.endsWith(".ndjson")).sort();
			} catch (e) {
				erreurs.push({ chemin, message: `illisible : ${e instanceof Error ? e.message : String(e)}` });
				continue;
			}
			if (entrees.length === 0) {
				erreurs.push({ chemin, message: "aucun fichier .ndjson dans le répertoire" });
				continue;
			}
			for (const nom of entrees) fichiers.push(join(chemin, nom));
		} else {
			fichiers.push(chemin);
		}
	}
	return { fichiers, erreurs };
}

/** Accumulateur de couverture d'un champ sur toutes les lignes lues. */
type AccumulateurChamp = {
	nonNull: number;
	numeriques: number;
	nonZero: number;
	distincts: Map<string, unknown>;
	min: number | null;
	max: number | null;
};

function nouvelAccumulateur(): AccumulateurChamp {
	return { nonNull: 0, numeriques: 0, nonZero: 0, distincts: new Map(), min: null, max: null };
}

function accumuler(acc: AccumulateurChamp, valeur: unknown): void {
	if (valeur === null || valeur === undefined) return;
	acc.nonNull += 1;
	acc.distincts.set(cleDistinct(valeur), valeur);
	if (typeof valeur === "number" && Number.isFinite(valeur)) {
		acc.numeriques += 1;
		if (valeur !== 0) acc.nonZero += 1;
		acc.min = acc.min === null ? valeur : Math.min(acc.min, valeur);
		acc.max = acc.max === null ? valeur : Math.max(acc.max, valeur);
	}
}

type GroupeAcc = { lignes: number; splits: Set<string>; geographes: Set<string> };

/** Audite un fichier NDJSON déjà lu (lignes parsées) et renvoie son rapport. */
function auditer(chemin: string, lignes: Record<string, unknown>[], lignesInvalides: number[], partNa: number): RapportFichier {
	const avertissements: string[] = [];
	const erreursDures: string[] = [];
	if (lignesInvalides.length > 0) {
		erreursDures.push(
			`${lignesInvalides.length} ligne(s) JSON invalide(s) ou non-objet (lignes ${lignesInvalides.slice(0, MAX_EXEMPLES).join(", ")})`,
		);
	}

	// 1. Couverture par champ, sur l'union des clés rencontrées.
	const accumulateurs = new Map<string, AccumulateurChamp>();
	for (const ligne of lignes) {
		for (const [champ, valeur] of Object.entries(ligne)) {
			let acc = accumulateurs.get(champ);
			if (acc === undefined) {
				acc = nouvelAccumulateur();
				accumulateurs.set(champ, acc);
			}
			accumuler(acc, valeur);
		}
	}
	const champs: Record<string, CouvertureChamp> = {};
	for (const [nom, acc] of accumulateurs) {
		const constante = acc.distincts.size === 1;
		const couverture: CouvertureChamp = {
			non_null: acc.nonNull,
			non_zero: acc.numeriques > 0 ? acc.nonZero : null,
			distincts: acc.distincts.size,
			min: acc.min,
			max: acc.max,
			constante,
		};
		if (constante) {
			const valeur = acc.distincts.values().next().value;
			couverture.valeur_constante = formaterValeur(valeur);
			avertissements.push(
				`Champ constant : ${nom} = ${couverture.valeur_constante} sur ${acc.nonNull} ligne(s) non nulle(s) — variance nulle, feature inutile`,
			);
		}
		champs[nom] = couverture;
	}
	const aChamp = (nom: string): boolean => accumulateurs.has(nom);

	// 2. Audit d'étiquette : classe déterminée par le département ?
	let derivable: boolean | null = null;
	let detailEtiquette = aChamp("geographie")
		? "champ `departement` absent : audit d'étiquette non applicable"
		: aChamp("departement")
			? "champ `geographie` absent : audit d'étiquette non applicable"
			: "champs `geographie`/`departement` absents : audit d'étiquette non applicable";
	let deptsDistincls = 0;
	let deptsPurs = 0;
	const deptsMixtes: string[] = [];
	if (aChamp("geographie") && aChamp("departement")) {
		const parDept = new Map<string, Set<string>>();
		for (const ligne of lignes) {
			const dept = ligne["departement"];
			const geo = ligne["geographie"];
			if (dept === null || dept === undefined || geo === null || geo === undefined) continue;
			const cleDept = String(dept);
			let classes = parDept.get(cleDept);
			if (classes === undefined) {
				classes = new Set();
				parDept.set(cleDept, classes);
			}
			classes.add(String(geo));
		}
		deptsDistincls = parDept.size;
		for (const [dept, classes] of parDept) {
			if (classes.size === 1) deptsPurs += 1;
			else deptsMixtes.push(dept);
		}
		derivable = deptsDistincls > 0 && deptsMixtes.length === 0;
		if (derivable) {
			detailEtiquette =
				`étiquette dérivable d'une feature incluse : la classe géographique est entièrement déterminée ` +
				`par le département (${deptsPurs}/${deptsDistincls} départements purs)` ;
			avertissements.push(
				`Étiquette dérivable d'une feature incluse : « geographie » est entièrement déterminée par ` +
					`« departement » (${deptsPurs}/${deptsDistincls} départements purs) — risque de fuite d'étiquette`,
			);
		} else {
			detailEtiquette =
				`classe non dérivable du département : ${deptsPurs}/${deptsDistincls} départements purs, ` +
				`${deptsMixtes.length} mixte(s) (${deptsMixtes.slice(0, MAX_EXEMPLES).join(", ")})`;
		}
	}

	// Distribution `expose` par classe géographique (ou globale à défaut).
	const exposeParClasse: RapportFichier["etiquette"]["expose_par_classe"] = {};
	if (aChamp("expose")) {
		for (const ligne of lignes) {
			const geo = aChamp("geographie") ? ligne["geographie"] : undefined;
			const cleClasse = geo === null || geo === undefined ? "(global)" : String(geo);
			let bilan = exposeParClasse[cleClasse];
			if (bilan === undefined) {
				bilan = { true: 0, false: 0, autre: 0, total: 0 };
				exposeParClasse[cleClasse] = bilan;
			}
			bilan.total += 1;
			if (ligne["expose"] === true) bilan.true += 1;
			else if (ligne["expose"] === false) bilan.false += 1;
			else bilan.autre += 1;
		}
	}

	// 3. Audit de groupes : doublons et groupes à cheval (erreurs dures).
	const champGroupe = CHAMPS_GROUPE.find((nom) => aChamp(nom)) ?? null;
	const groupes = new Map<string, GroupeAcc>();
	let lignesAvecGroupe = 0;
	if (champGroupe !== null) {
		for (const ligne of lignes) {
			const valeur = ligne[champGroupe];
			if (valeur === null || valeur === undefined) continue;
			lignesAvecGroupe += 1;
			const cle = String(valeur);
			let acc = groupes.get(cle);
			if (acc === undefined) {
				acc = { lignes: 0, splits: new Set(), geographes: new Set() };
				groupes.set(cle, acc);
			}
			acc.lignes += 1;
			if (ligne["split"] !== null && ligne["split"] !== undefined) acc.splits.add(String(ligne["split"]));
			if (ligne["geographie"] !== null && ligne["geographie"] !== undefined) {
				acc.geographes.add(String(ligne["geographie"]));
			}
		}
	}
	const doublons: { groupe: string; lignes: number }[] = [];
	const aChevalSplit: string[] = [];
	const aChevalGeo: string[] = [];
	for (const [cle, acc] of groupes) {
		if (acc.lignes > 1) doublons.push({ groupe: cle, lignes: acc.lignes });
		if (acc.splits.size > 1) aChevalSplit.push(cle);
		if (acc.geographes.size > 1) aChevalGeo.push(cle);
	}
	doublons.sort((x, y) => y.lignes - x.lignes || x.groupe.localeCompare(y.groupe));
	aChevalSplit.sort();
	aChevalGeo.sort();
	if (doublons.length > 0) {
		erreursDures.push(
			`${doublons.length} groupe(s) en doublon sur « ${champGroupe} » (ex. ${doublons
				.slice(0, MAX_EXEMPLES)
				.map((d) => `${d.groupe} ×${d.lignes}`)
				.join(", ")})`,
		);
	}
	if (aChevalSplit.length > 0) {
		erreursDures.push(
			`${aChevalSplit.length} groupe(s) à cheval train/eval — fuite entre train et eval (ex. ${aChevalSplit
				.slice(0, MAX_EXEMPLES)
				.join(", ")})`,
		);
	}
	if (aChevalGeo.length > 0) {
		erreursDures.push(
			`${aChevalGeo.length} groupe(s) à cheval NA/hors-NA (ex. ${aChevalGeo.slice(0, MAX_EXEMPLES).join(", ")})`,
		);
	}

	// 4. Ratio de classe sur les lignes portant un split.
	let lignesAvecSplit = 0;
	let na = 0;
	for (const ligne of lignes) {
		if (ligne["split"] === null || ligne["split"] === undefined) continue;
		lignesAvecSplit += 1;
		if (ligne["geographie"] === "NA") na += 1;
	}
	const denominateur = lignesAvecSplit;
	const partMesuree = denominateur > 0 && aChamp("geographie") ? na / denominateur : null;
	const ecart = partMesuree === null ? null : Math.abs(partMesuree - partNa);
	const conforme = ecart === null ? null : ecart <= TOLERANCE_PART_NA;
	if (partMesuree !== null && conforme === false) {
		avertissements.push(
			`Ratio de classe hors tolérance : part NA mesurée ${(partMesuree * 100).toFixed(2)} % ` +
				`vs cible ${(partNa * 100).toFixed(2)} % (écart ${((ecart ?? 0) * 100).toFixed(2)} pts, tolérance ${TOLERANCE_PART_NA * 100} pts)`,
		);
	}

	return {
		chemin,
		lignes: lignes.length,
		lignes_invalides: lignesInvalides.length,
		champs,
		etiquette: {
			derivable_du_departement: derivable,
			detail: detailEtiquette,
			departements_distincts: deptsDistincls,
			departements_purs: deptsPurs,
			departements_mixtes: deptsMixtes.slice(0, MAX_EXEMPLES),
			expose_par_classe: exposeParClasse,
		},
		groupes: {
			champ: champGroupe,
			distincts: groupes.size,
			lignes_avec_groupe: lignesAvecGroupe,
			lignes_sans_groupe: lignes.length - lignesAvecGroupe,
			doublons: doublons.slice(0, MAX_EXEMPLES),
			a_cheval_split: aChevalSplit.slice(0, MAX_EXEMPLES),
			a_cheval_geographie: aChevalGeo.slice(0, MAX_EXEMPLES),
		},
		ratio_classe: {
			lignes_avec_split: lignesAvecSplit,
			na,
			part_na_mesuree: partMesuree,
			part_na_cible: partNa,
			tolerance: TOLERANCE_PART_NA,
			ecart,
			conforme,
		},
		avertissements,
		erreurs_dures: erreursDures,
	};
}

/** Lit et audite un fichier ; lève si le fichier est illisible. */
function auditerFichier(chemin: string, partNa: number): RapportFichier {
	const texte = readFileSync(chemin, "utf8");
	const lignes: Record<string, unknown>[] = [];
	const invalides: number[] = [];
	const brutes = texte.split("\n");
	for (let i = 0; i < brutes.length; i += 1) {
		const brute = brutes[i];
		if (brute === undefined || brute.trim() === "") continue;
		try {
			const parsed: unknown = JSON.parse(brute);
			if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
				invalides.push(i + 1);
			} else {
				lignes.push(parsed as Record<string, unknown>);
			}
		} catch {
			invalides.push(i + 1);
		}
	}
	return auditer(chemin, lignes, invalides, partNa);
}

/** Rend le rapport d'un fichier en texte français lisible. */
function rapportTexte(r: RapportFichier): string {
	const out: string[] = [];
	out.push(`\n=== ${r.chemin} — ${r.lignes} ligne(s) valide(s), ${r.lignes_invalides} invalide(s) ===`);
	out.push("Couverture par champ (non-null / non-zéro si numérique / distincts / min-max) :");
	for (const [nom, c] of Object.entries(r.champs)) {
		const minMax = c.min === null ? "" : ` | min ${c.min} / max ${c.max}`;
		const nonZero = c.non_zero === null ? "" : ` | non-zéro ${c.non_zero} (${pourcentage(c.non_zero, r.lignes)})`;
		const constante = c.constante ? ` | CONSTANTE = ${c.valeur_constante ?? "?"}` : "";
		out.push(
			`  ${nom} : non-null ${c.non_null}/${r.lignes} (${pourcentage(c.non_null, r.lignes)})${nonZero} | distincts ${c.distincts}${minMax}${constante}`,
		);
	}
	out.push(`Étiquette : ${r.etiquette.detail}`);
	const classesExpose = Object.entries(r.etiquette.expose_par_classe);
	if (classesExpose.length > 0) {
		out.push("Distribution expose par classe géographique :");
		for (const [classe, b] of classesExpose) {
			out.push(
				`  ${classe} : true ${b.true} / false ${b.false}${b.autre > 0 ? ` / autre ${b.autre}` : ""} (total ${b.total}, soit ${pourcentage(b.true, b.total)} de true)`,
			);
		}
	} else {
		out.push("Distribution expose : champ `expose` absent.");
	}
	const g = r.groupes;
	if (g.champ === null) {
		out.push("Groupes : aucun champ groupe/slug/org_id présent.");
	} else {
		out.push(
			`Groupes (champ « ${g.champ} ») : ${g.distincts} distinct(s), ${g.lignes_avec_groupe} ligne(s) avec groupe, ` +
				`${g.lignes_sans_groupe} sans groupe, ${g.doublons.length} doublon(s) affiché(s)` +
				`${g.doublons.length > 0 ? ` (${g.doublons.map((d) => `${d.groupe} ×${d.lignes}`).join(", ")})` : ""}` +
				`, ${g.a_cheval_split.length} à cheval train/eval, ${g.a_cheval_geographie.length} à cheval NA/hors-NA`,
		);
	}
	const rc = r.ratio_classe;
	out.push(
		rc.part_na_mesuree === null
			? `Ratio de classe : non mesurable (${rc.lignes_avec_split} ligne(s) avec split, classe géographique absente ou vide)`
			: `Ratio de classe : part NA ${(rc.part_na_mesuree * 100).toFixed(2)} % ` +
					`(${rc.na}/${rc.lignes_avec_split} lignes avec split) vs cible ${(rc.part_na_cible * 100).toFixed(2)} % ` +
					`(tolérance ±${(rc.tolerance * 100).toFixed(0)} pts) — ${rc.conforme ? "conforme" : "HORS TOLÉRANCE"}`,
	);
	for (const a of r.avertissements) out.push(`  ⚠ ${a}`);
	for (const e of r.erreurs_dures) out.push(`  ✗ ERREUR DURE : ${e}`);
	return out.join("\n");
}

function principal(): number {
	let options: Options;
	try {
		options = analyserArguments(process.argv.slice(2));
	} catch (e) {
		const message = e instanceof Error ? e.message : String(e);
		console.error(`Erreur d'arguments : ${message}`);
		return 3;
	}

	const { fichiers, erreurs } = resoudreFichiers(options.chemins);
	const rapports: RapportFichier[] = [];
	for (const fichier of fichiers) {
		try {
			rapports.push(auditerFichier(fichier, options.partNa));
		} catch (e) {
			erreurs.push({
				chemin: fichier,
				message: `illisible : ${e instanceof Error ? e.message : String(e)}`,
			});
		}
	}

	const erreursDuresTotal = rapports.reduce((n, r) => n + r.erreurs_dures.length, 0);
	const avertissementsTotal = rapports.reduce((n, r) => n + r.avertissements.length, 0);
	const lignesTotal = rapports.reduce((n, r) => n + r.lignes, 0);
	// 3 (introuvable/illisible) prime sur 2 (erreur dure).
	const code = erreurs.length > 0 ? 3 : erreursDuresTotal > 0 ? 2 : 0;

	const resume = {
		fichiers_audites: rapports.length,
		fichiers_en_erreur: erreurs.length,
		lignes_total: lignesTotal,
		erreurs_dures: erreursDuresTotal,
		avertissements: avertissementsTotal,
		part_na_cible: options.partNa,
		tolerance: TOLERANCE_PART_NA,
		code_sortie: code,
	};

	if (options.json) {
		// stdout uniquement : aucun log parasite, aucune écriture disque.
		console.log(JSON.stringify({ fichiers: rapports, erreurs, resume }, null, 2));
	} else {
		for (const r of rapports) console.log(rapportTexte(r));
		for (const e of erreurs) console.error(`\n✗ ERREUR : ${e.chemin} — ${e.message} (code 3)`);
		console.log(
			`\n=== Résumé global : ${rapports.length} fichier(s) audité(s), ${erreurs.length} en erreur, ` +
				`${lignesTotal} ligne(s), ${erreursDuresTotal} erreur(s) dure(s), ${avertissementsTotal} avertissement(s) ` +
				`→ code de sortie ${code} ===`,
		);
	}
	return code;
}

process.exitCode = principal();
