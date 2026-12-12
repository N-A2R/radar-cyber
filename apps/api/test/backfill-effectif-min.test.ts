/**
 * Backfill d'`effectif_min` (`scripts/backfill-effectif-min.mts`) sur un zip
 * fixture : dry-run sans écriture, `--apply` qui remplit seulement les lignes
 * à `effectif_min IS NULL`, jamais d'écrasement, et idempotence au rejeu.
 *
 * Note fixture : `org.siren` est unique, donc « déjà renseignée » est testé
 * avec un second siège (siren B, tranche 31) pré-rempli à 42 : le backfill ne
 * doit pas le toucher. Le repli unité légale est exercé sur l'organisation D
 * (aucune tranche établissement, tranche UL 12 → 20) ; C n'a que des tranches
 * NN et reste NULL. A est présente en UL (12) mais doit garder 50 (repli sans
 * écrasement de la tranche établissement).
 *
 * Un second test couvre `--ul` seul (aucun stock établissement) : les SIREN
 * traités sont bornés aux candidats lus en base, jamais à tout le stock.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { backfillEffectif, type QueryFn } from "../../../scripts/backfill-effectif-min.mts";
import { query } from "../src/db.js";
import { sirenUnique } from "./helpers/siren.js";

const TAG = "test-backfill-effectif";
const SIREN_A = sirenUnique(`${TAG}:a`);
const SIREN_B = sirenUnique(`${TAG}:b`);
const SIREN_C = sirenUnique(`${TAG}:c`);
const SIREN_D = sirenUnique(`${TAG}:d`);
const SIREN_NON_SIEGE = sirenUnique(`${TAG}:non-siege`);
const SIREN_RESTREINT = sirenUnique(`${TAG}:restreint`);
const SIREN_E = sirenUnique(`${TAG}:e`);
const SIREN_DEPT_DANS = sirenUnique(`${TAG}:dept-dans`);
const SIREN_DEPT_HORS = sirenUnique(`${TAG}:dept-hors`);
const SIREN_DUP = sirenUnique(`${TAG}:dup`);
const SIREN_NN = sirenUnique(`${TAG}:nn`);
const SIREN_LIMITE_2 = sirenUnique(`${TAG}:limite-2`);
const SIREN_F = sirenUnique(`${TAG}:f`);

const DIR = mkdtempSync(join(tmpdir(), "backfill-effectif-"));

function zipCsv(membre: string, contenu: string): string {
	writeFileSync(join(DIR, membre), contenu, "utf8");
	const archive = join(DIR, `${membre.replace(/\.csv$/, "")}.zip`);
	execFileSync("zip", ["-q", archive, membre], { cwd: DIR });
	return archive;
}

const ETAB_ZIP = zipCsv(
	"StockEtablissement.csv",
	[
		"siren,etablissementsiege,statutdiffusionetablissement,trancheeffectifsetablissement,codepostaletablissement",
		`${SIREN_A},true,O,21,16000`,
		`${SIREN_B},true,O,31,17000`,
		`${SIREN_C},true,O,NN,16000`,
		`${SIREN_NON_SIEGE},false,O,31,16000`,
		`${SIREN_RESTREINT},true,P,32,16000`,
	].join("\n") + "\n",
);

const UL_ZIP = zipCsv(
	"StockUniteLegale.csv",
	[
		"siren,trancheeffectifsunitelegale",
		`${SIREN_A},12`,
		`${SIREN_C},NN`,
		`${SIREN_D},12`,
	].join("\n") + "\n",
);

/** Stock UL réduit au seul SIREN E, pour le mode sans établissements. */
const UL_ZIP_E = zipCsv(
	"StockUniteLegaleE.csv",
	["siren,trancheeffectifsunitelegale", `${SIREN_E},12`].join("\n") + "\n",
);

/** Stock ciblé pour les filtres : doublon, NN/vide, siège hors département. */
const ETAB_ZIP_FILTRES = zipCsv(
	"StockEtablissementFiltres.csv",
	[
		"siren,etablissementsiege,statutdiffusionetablissement,trancheeffectifsetablissement,codepostaletablissement",
		`${SIREN_DEPT_DANS},true,O,21,16000`,
		`${SIREN_DEPT_HORS},true,O,21,17000`,
		`${SIREN_DUP},true,O,21,16000`,
		`${SIREN_DUP},true,O,31,16000`,
		`${SIREN_NN},true,O,NN,16000`,
		`${SIREN_NN},true,O,,16000`,
		`${SIREN_LIMITE_2},true,O,31,16000`,
	].join("\n") + "\n",
);

/** Candidats bornés aux sirens du test : la base partagée contient des milliers d'org. */
const SIRENS_ISOLES = [
	SIREN_DEPT_DANS,
	SIREN_DEPT_HORS,
	SIREN_DUP,
	SIREN_NN,
	SIREN_LIMITE_2,
];
const queryFnIsole: QueryFn = async (texte, parametres = []) => {
	if (texte.includes("SELECT id, siren FROM org")) {
		const dernierId = Number(parametres[0] ?? 0);
		const lignes = SIRENS_ISOLES.map((siren, i) => ({ id: i + 1, siren }))
			.filter((ligne) => ligne.id > dernierId)
			.slice(0, 1000);
		return { rows: lignes, rowCount: lignes.length };
	}
	return query(texte, parametres);
};

/** Stock UL réduit au seul SIREN F, réservé au test bitemporel. */
const UL_ZIP_F = zipCsv(
	"StockUniteLegaleF.csv",
	["siren,trancheeffectifsunitelegale", `${SIREN_F},12`].join("\n") + "\n",
);

/** effectif_min lu en base pour un siren de test. */
async function effectif(siren: string): Promise<number | null> {
	const res = await query<{ effectif_min: number | null }>(
		"SELECT effectif_min FROM org WHERE siren = $1",
		[siren],
	);
	assert.equal(res.rows.length, 1, `org attendue pour ${siren}`);
	return res.rows[0]!.effectif_min;
}

async function insererOrg(lettre: string, siren: string, effectifMin: number | null): Promise<void> {
	await query(
		`INSERT INTO org (name, slug, kind, siren, effectif_min)
		 VALUES ($1, $2, 'entreprise', $3, $4)`,
		[`Organisation backfill ${lettre}`, `${TAG}-${lettre.toLowerCase()}`, siren, effectifMin],
	);
}

test("backfill effectif_min : dry-run, apply filtré IS NULL, idempotence", async () => {
	await insererOrg("A", SIREN_A, null);
	await insererOrg("B", SIREN_B, 42);
	await insererOrg("C", SIREN_C, null);
	await insererOrg("D", SIREN_D, null);

	// Dry-run par défaut : comptages seuls, aucune écriture.
	const dry = await backfillEffectif({ etabZip: ETAB_ZIP, ulZip: UL_ZIP });
	assert.equal(dry.dryRun, true);
	assert.equal(dry.maj, 0);
	// Candidats = lignes de org à effectif_min NULL : A, C, D (B est déjà à 42),
	// parmi d'autres organisations éventuellement présentes dans la base de test.
	assert.ok(dry.candidats >= 3, "A, C et D doivent être candidats");
	assert.equal(dry.sirensAvecTranche, 2, "A (50) et D (20) ; B hors candidats, C en NN ignorée");
	assert.equal(await effectif(SIREN_A), null);
	assert.equal(await effectif(SIREN_D), null);

	// --limite borne le lot traité.
	const borne = await backfillEffectif({ etabZip: ETAB_ZIP, ulZip: UL_ZIP, limite: 1 });
	assert.equal(borne.sirensAvecTranche, 1);
	assert.equal(borne.maj, 0);

	// --apply : A et D remplis, B jamais écrasé, C sans tranche.
	const applique = await backfillEffectif({ etabZip: ETAB_ZIP, ulZip: UL_ZIP, apply: true });
	assert.equal(applique.dryRun, false);
	assert.equal(applique.maj, 2);
	assert.equal(await effectif(SIREN_A), 50, "tranche établissement 21 → 50, pas le repli UL 12");
	assert.equal(await effectif(SIREN_B), 42, "déjà renseignée : jamais écrasée par 200");
	assert.equal(await effectif(SIREN_C), null, "tranches NN ignorées");
	assert.equal(await effectif(SIREN_D), 20, "repli unité légale 12 → 20");

	// Second --apply : plus rien à mettre à jour.
	const rejeu = await backfillEffectif({ etabZip: ETAB_ZIP, ulZip: UL_ZIP, apply: true });
	assert.equal(rejeu.maj, 0);
	assert.equal(await effectif(SIREN_A), 50);
});

test("bitemporal : le backfill ignore les versions closes de org", async () => {
	await query(
		`INSERT INTO org (name, slug, kind, siren, effectif_min, valid_from, valid_to, superseded_at)
		 VALUES ($1, $2, 'entreprise', $3, NULL, now() - interval '2 days',
		         now() - interval '1 day', now() - interval '1 day')`,
		["Orgo Backfill Supersedee", `${TAG}-supersedee`, SIREN_F],
	);
	const applique = await backfillEffectif({ ulZip: UL_ZIP_F, apply: true });
	assert.equal(applique.sirensAvecTranche, 0, "version close retenue comme candidate");
	assert.equal(applique.maj, 0, "version close mise à jour par le backfill");
	assert.equal(await effectif(SIREN_F), null, "effectif_min écrit sur une version close");
});

test("ul seul : stock unité légale sans établissements, passe bornée aux candidats de la base", async () => {
	await insererOrg("E", SIREN_E, null);
	const r = await backfillEffectif({ ulZip: UL_ZIP_E, apply: true });
	assert.equal(r.dryRun, false);
	assert.equal(r.lignesEtab, 0, "aucun stock établissement fourni");
	assert.ok(r.candidats >= 1, "les candidats viennent de la base, pas du stock");
	assert.equal(r.maj, 1);
	assert.equal(await effectif(SIREN_E), 20, "tranche UL 12 → 20");

	// Aucun stock : refus explicite plutôt qu'une passe silencieuse à vide.
	await assert.rejects(() => backfillEffectif({}), /au moins un stock/);
});

test("filtres --dept et --limite : lot borné, siège hors département ignoré, doublons et tranches NN sans écriture", async () => {
	await insererOrg("F", SIREN_DEPT_DANS, null);
	await insererOrg("G", SIREN_DEPT_HORS, null);
	await insererOrg("H", SIREN_DUP, null);
	await insererOrg("I", SIREN_NN, null);
	await insererOrg("J", SIREN_LIMITE_2, null);

	const options = {
		etabZip: ETAB_ZIP_FILTRES,
		apply: true,
		depts: ["16"],
		limite: 2,
	};
	const r = await backfillEffectif(options, { queryFn: queryFnIsole });

	// --dept : seul le siège du 16 est retenu, même avec une tranche valide ailleurs.
	assert.equal(await effectif(SIREN_DEPT_HORS), null, "siège 17000 hors --dept=16");
	assert.equal(await effectif(SIREN_DEPT_DANS), 50, "tranche 21 → 50");

	// --limite : le lot est exactement les deux premières tranches utiles du flux,
	// pas seulement une borne numérique ; le doublon ne consomme qu'une place.
	assert.equal(r.sirensAvecTranche, 2);
	assert.equal(r.maj, 2);
	assert.equal(await effectif(SIREN_DUP), 50, "première tranche gagne sur la ligne dupliquée");
	assert.equal(await effectif(SIREN_LIMITE_2), null, "troisième siren utile exclu par --limite=2");
	assert.equal(await effectif(SIREN_NN), null, "NN et tranche vide n'écrivent jamais");
	assert.equal(r.lignesEtab, 7, "les lignes sont comptées avant filtrage et déduplication");
	assert.equal(r.absents, 0);
	assert.equal(r.dejaRenseignees, 0);

	// Rejeu avec les mêmes filtres : idempotent, aucun UPDATE supplémentaire.
	const rejeu = await backfillEffectif(options, { queryFn: queryFnIsole });
	assert.equal(rejeu.maj, 0);
	assert.equal(await effectif(SIREN_DEPT_DANS), 50);
	assert.equal(await effectif(SIREN_DUP), 50);
});

after(async () => {
	await query("DELETE FROM org WHERE slug LIKE $1", [`${TAG}-%`]);
	rmSync(DIR, { recursive: true, force: true });
});
