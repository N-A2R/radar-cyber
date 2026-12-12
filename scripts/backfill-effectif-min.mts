/**
 * Backfill de `org.effectif_min` depuis les stocks SIRENE (établissements +
 * unités légales).
 *
 * Pourquoi ce script existe : l'import
 * `scripts/import-sirene-stock-na.mts` insère en
 * `ON CONFLICT (siren) DO NOTHING`, donc rejouer cet import ne remplit jamais
 * `effectif_min` sur les organisations déjà présentes en base. Sur 1,5 M de
 * lignes `org`, seules celles créées par l'import initial portent une tranche
 * d'effectifs ; les autres ont un SIREN mais `effectif_min IS NULL`.
 *
 * Ce script ne fait QUE des
 *   UPDATE org SET effectif_min = $1
 *   WHERE siren = ANY($2::text[]) AND effectif_min IS NULL AND valid_to IS NULL
 * Jamais d'INSERT, jamais d'écrasement d'une valeur déjà renseignée : la
 * clause `IS NULL` rend l'exécution idempotente et rejouable sans risque.
 * `valid_to IS NULL` borne tout à la version courante de `org` (bitemporelle) :
 * une version close n'est ni candidate ni mise à jour.
 *
 * L'ensemble des SIREN à traiter est lu une fois dans `org`
 * (`effectif_min IS NULL` sur la version courante) : la mémoire est bornée par le référentiel, pas par
 * les dizaines de millions de lignes des stocks nationaux. Au moins un stock
 * suffit : `--ul` seul utilise la tranche de l'unité légale, sans passer par
 * les établissements.
 *
 * Sources (lecture en streaming via `unzip -p`, rien n'est extrait sur disque) :
 *   1. `StockEtablissement` — sièges diffusibles (`etablissementSiege=true`,
 *      `statutDiffusionEtablissement=O`), tranche `trancheeffectifsetablissement` ;
 *      filtre département optionnel sur `codePostalEtablissement`.
 *   2. `StockUniteLegale` — `trancheeffectifsunitelegale`, uniquement en repli
 *      pour les sirens sans tranche établissement.
 * Les tranches `NN` (non renseigné) ou vides sont ignorées ; la conversion
 * tranche → borne basse passe par `TRANCHE_EFFECTIF_MIN` (sirene-commun.mts).
 *
 * Usage :
 *   DATABASE_URL=... tsx scripts/backfill-effectif-min.mts \
 *     --etab=<StockEtablissement.zip> --ul=<StockUniteLegale.zip> \
 *     [--apply] [--dept=16,17] [--limite=N]
 *
 * Sans `--apply`, le script est en DRY-RUN : lecture des stocks et comptages,
 * aucune écriture en base. `--apply` est la seule porte d'écriture.
 */
import { pathToFileURL } from "node:url";
import { closePools, query } from "../apps/api/src/db.js";
import { TRANCHE_EFFECTIF_MIN, lireCsv } from "./sirene-commun.mts";

export type BackfillOptions = {
	/** StockEtablissement (tranche du siège). Facultatif si `ulZip` est fourni. */
	etabZip?: string;
	/** StockUniteLegale (tranche de l'unité légale, repli). Facultatif si `etabZip` est fourni. */
	ulZip?: string;
	/** Sans `--apply` : dry-run, aucune écriture. */
	apply?: boolean;
	/** Départements (préfixes du code postal établissement), ex. ["16", "17"]. */
	depts?: string[];
	/** Borne le nombre de sirens du lot effectivement traité. */
	limite?: number;
};

export type QueryFn = (
	texte: string,
	parametres?: unknown[],
) => Promise<{ rows: any[]; rowCount: number | null }>;

export type BackfillIo = {
	lireCsv?: typeof lireCsv;
	queryFn?: QueryFn;
};

export type BackfillResult = {
	lignesEtab: number;
	lignesUl: number;
	/** SIREN candidats lus en base (`effectif_min IS NULL`) avant les passes CSV. */
	candidats: number;
	sirensAvecTranche: number;
	/** Organisations mises à jour (somme des rowCount ; 0 en dry-run). */
	maj: number;
	/** Sirens du lot absents de `org` (mesurés par un count préalable). */
	absents: number;
	/**
	 * Sirens du lot présents dans `org` mais non mis à jour car `effectif_min`
	 * déjà renseigné. En `--apply` : total du lot − rowCount − absents
	 * (approximation documentée, `siren` étant unique dans `org`). En dry-run :
	 * présents − ceux dont `effectif_min IS NULL` (comptés au préalable).
	 */
	dejaRenseignees: number;
	dryRun: boolean;
};

const COLONNES_ETAB = [
	"siren",
	"etablissementsiege",
	"statutdiffusionetablissement",
	"trancheeffectifsetablissement",
	"codepostaletablissement",
] as const;

const COLONNES_UL = ["siren", "trancheeffectifsunitelegale"] as const;

const PAQUET = 1000;

/** Tranche SIRENE → borne basse, ou undefined si NN/vide/inconnue. */
function effectifDe(tranche: string): number | undefined {
	return TRANCHE_EFFECTIF_MIN[tranche.trim()];
}

export async function backfillEffectif(
	options: BackfillOptions,
	io: BackfillIo = {},
): Promise<BackfillResult> {
	const lire = io.lireCsv ?? lireCsv;
	const executer = io.queryFn ?? query;
	const apply = options.apply ?? false;
	const depts = options.depts?.filter((d) => d.length > 0) ?? [];
	if (!options.etabZip && !options.ulZip) throw new Error("au moins un stock est requis : --etab et/ou --ul");
	const sirenVersEffectif = new Map<string, number>();

	// Candidats lus une fois en base, page par page : la mémoire reste bornée
	// par le référentiel (≈ 1,3 M de SIREN), jamais par les stocks nationaux.
	const candidats = new Set<string>();
	let dernierId = 0;
	for (;;) {
		const page = await executer(
			`SELECT id, siren FROM org
			  WHERE effectif_min IS NULL AND siren IS NOT NULL AND valid_to IS NULL AND id > $1
			  ORDER BY id LIMIT $2`,
			[dernierId, PAQUET],
		);
		if (page.rows.length === 0) break;
		for (const r of page.rows) candidats.add(String(r.siren));
		dernierId = Number(page.rows[page.rows.length - 1]!.id);
	}

	// Passage 1 — établissements : sièges diffusibles, première tranche gagne.
	let lignesEtab = 0;
	if (options.etabZip) {
		await lire(options.etabZip, COLONNES_ETAB, (e) => {
			lignesEtab++;
			const siege = e.etablissementsiege.toLowerCase();
			if (siege !== "true" && siege !== "oui") return;
			if (e.statutdiffusionetablissement.toUpperCase() !== "O") return;
			if (depts.length > 0 && !depts.some((d) => e.codepostaletablissement.startsWith(d))) return;
			if (!e.siren || !candidats.has(e.siren) || sirenVersEffectif.has(e.siren)) return;
			const effectif = effectifDe(e.trancheeffectifsetablissement);
			if (effectif !== undefined) sirenVersEffectif.set(e.siren, effectif);
		});
	}

	// Passage 2 — unités légales : repli seulement, jamais d'écrasement.
	let lignesUl = 0;
	if (options.ulZip) {
		await lire(options.ulZip, COLONNES_UL, (e) => {
			lignesUl++;
			if (!e.siren || !candidats.has(e.siren) || sirenVersEffectif.has(e.siren)) return;
			const effectif = effectifDe(e.trancheeffectifsunitelegale);
			if (effectif !== undefined) sirenVersEffectif.set(e.siren, effectif);
		});
	}

	// --limite borne le lot traité (les deux passages restent complets).
	const lot = [...sirenVersEffectif.entries()].slice(
		0,
		options.limite !== undefined ? Math.max(0, options.limite) : undefined,
	);
	const total = lot.length;

	// Comptage préalable : présents dans org et effectif_min encore NULL.
	let presents = 0;
	let nulls = 0;
	for (let i = 0; i < total; i += PAQUET) {
		const sirens = lot.slice(i, i + PAQUET).map(([siren]) => siren);
		const res = await executer(
			`SELECT count(*)::int AS presents,
			        count(*) FILTER (WHERE effectif_min IS NULL)::int AS nulls
			 FROM org WHERE siren = ANY($1::text[]) AND valid_to IS NULL`,
			[sirens],
		);
		presents += Number(res.rows[0]?.presents ?? 0);
		nulls += Number(res.rows[0]?.nulls ?? 0);
	}
	const absents = total - presents;

	// Écriture : groupée par valeur d'effectif, par paquets de 1000.
	// UPDATE seul, filtré IS NULL — jamais d'INSERT ni d'écrasement.
	let maj = 0;
	if (apply) {
		const parEffectif = new Map<number, string[]>();
		for (const [siren, effectif] of lot) {
			const groupe = parEffectif.get(effectif);
			if (groupe) groupe.push(siren);
			else parEffectif.set(effectif, [siren]);
		}
		for (const [effectif, sirens] of parEffectif) {
			for (let i = 0; i < sirens.length; i += PAQUET) {
				const res = await executer(
					`UPDATE org SET effectif_min = $1
					 WHERE siren = ANY($2::text[]) AND effectif_min IS NULL AND valid_to IS NULL`,
					[effectif, sirens.slice(i, i + PAQUET)],
				);
				maj += res.rowCount ?? 0;
			}
		}
	}

	const dejaRenseignees = apply ? total - maj - absents : presents - nulls;
	const resultat: BackfillResult = {
		lignesEtab,
		lignesUl,
		candidats: candidats.size,
		sirensAvecTranche: total,
		maj,
		absents,
		dejaRenseignees,
		dryRun: !apply,
	};

	console.log(
		`backfill effectif_min${apply ? "" : " (DRY-RUN, aucune écriture)"} : ` +
			`${lignesEtab.toLocaleString("fr-FR")} lignes établissement, ` +
			`${lignesUl.toLocaleString("fr-FR")} lignes unité légale, ` +
			`${candidats.size.toLocaleString("fr-FR")} candidats en base, ` +
			`${total.toLocaleString("fr-FR")} sirens avec tranche, ` +
			`${maj.toLocaleString("fr-FR")} organisations mises à jour, ` +
			`${absents.toLocaleString("fr-FR")} sirens absents de org, ` +
			`${dejaRenseignees.toLocaleString("fr-FR")} déjà renseignées`,
	);
	if (!apply) {
		console.log(
			`  dry-run : ${nulls.toLocaleString("fr-FR")} organisations seraient mises à jour ; ` +
				"relancer avec --apply pour écrire.",
		);
	}
	return resultat;
}

async function main(): Promise<void> {
	const args = process.argv.slice(2);
	const opt = (nom: string): string | null =>
		args.find((a) => a.startsWith(`--${nom}=`))?.split("=").slice(1).join("=") ?? null;

	const etabZip = opt("etab") ?? undefined;
	const ulZip = opt("ul") ?? undefined;
	if (!etabZip && !ulZip) {
		console.error(
			"usage: --etab=<StockEtablissement.zip> et/ou --ul=<StockUniteLegale.zip> [--apply] [--dept=16,17] [--limite=N]",
		);
		process.exitCode = 1;
		return;
	}
	const dept = opt("dept");
	const limiteBrute = opt("limite");
	const limite = limiteBrute === null ? undefined : Number.parseInt(limiteBrute, 10);
	if (limiteBrute !== null && (!Number.isFinite(limite) || (limite ?? -1) < 0)) {
		console.error(`--limite invalide : ${limiteBrute}`);
		process.exitCode = 1;
		return;
	}
	try {
		await backfillEffectif({
			etabZip,
			ulZip,
			apply: args.includes("--apply"),
			depts: dept === null ? [] : dept.split(",").map((d) => d.trim()).filter(Boolean),
			limite,
		});
	} catch (e) {
		console.error(e);
		process.exitCode = 1;
	} finally {
		await closePools();
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	await main();
}
