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
import { backfillEffectif } from "../../../scripts/backfill-effectif-min.mts";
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
	// Candidats = lignes de org à effectif_min NULL : A, C, D (B est déjà à 42).
	assert.equal(dry.candidats, 3);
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

after(async () => {
	await query("DELETE FROM org WHERE slug LIKE $1", [`${TAG}-%`]);
	rmSync(DIR, { recursive: true, force: true });
});
