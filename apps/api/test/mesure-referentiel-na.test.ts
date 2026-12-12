/**
 * Mesure Nouvelle-Aquitaine du référentiel : le script doit compter la seule
 * projection courante (`valid_to IS NULL`) des douze départements NA, et la
 * provenance d'enrichissement doit suivre exactement ces lignes.
 *
 * Le jeu de test sème trois entreprises du secteur industrie :
 *   - une courante en NA, complète (SIREN, domaine, geo, code postal) ;
 *   - une version archivée en NA, complète elle aussi ;
 *   - une courante hors NA, complète elle aussi.
 *
 * Si le filtre NA ou le filtre `valid_to IS NULL` disparaît, les compteurs de
 * la ligne industrie passent de 1 à 2 ou 3 : le test ne peut pas rester vert.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import { query } from "../src/db.js";

const RACINE = fileURLToPath(new URL("../../../", import.meta.url));
const TSX = fileURLToPath(new URL("../node_modules/.bin/tsx", import.meta.url));
const SCRIPT = fileURLToPath(new URL("../../../scripts/mesure-referentiel.mts", import.meta.url));
const DIR = mkdtempSync(join(tmpdir(), "mesure-referentiel-na-"));
const SORTIE = join(DIR, "referentiel.md");
const TITRE_NA = "## Nouvelle-Aquitaine : lignes courantes";

type OrgSemee = {
	slug: string;
	siren: string;
	dept: string;
	effectif: number;
	domain: string;
	lat: number;
	lon: number;
	source: string;
	validTo?: string;
};

async function semerOrg(o: OrgSemee): Promise<void> {
	const { rows } = await query<{ id: number }>(
		`INSERT INTO org (name, slug, kind, sector, dept, domain, siren, effectif_min, lat, lon, valid_from, valid_to)
		 VALUES ($1, $2, 'entreprise', 'industrie', $3, $4, $5, $6, $7, $8, '2020-01-01T00:00:00Z', $9)
		 RETURNING id`,
		[
			`Organisation ${o.slug}`,
			o.slug,
			o.dept,
			o.domain,
			o.siren,
			o.effectif,
			o.lat,
			o.lon,
			o.validTo ?? null,
		],
	);
	const id = rows[0]?.id;
	if (id === undefined) throw new Error(`org non insérée : ${o.slug}`);
	await query(
		`INSERT INTO org_enrichissement (org_id, champ, valeur, source, confiance)
		 VALUES ($1, 'domaine', $2, $3, 0.9),
		        ($1, 'siren', $4, $3, 0.9),
		        ($1, 'code_postal', $5, $3, 0.9),
		        ($1, 'geo', $6, $3, 0.9)`,
		[id, o.domain, o.source, o.siren, `${o.dept}000`, `${o.lat},${o.lon}`],
	);
}

after(() => rmSync(DIR, { recursive: true, force: true }));

test("mesure NA : seules les lignes courantes des douze départements sont comptées", async () => {
	await semerOrg({
		slug: "mesure-na-courante",
		siren: "111111111",
		dept: "16",
		effectif: 50,
		domain: "courant.example",
		lat: 44.84,
		lon: -0.58,
		source: "sirene-courant",
	});
	await semerOrg({
		slug: "mesure-na-archivee",
		siren: "222222222",
		dept: "17",
		effectif: 250,
		domain: "archive.example",
		lat: 45,
		lon: -1,
		source: "sirene-archive",
		validTo: "2025-01-01T00:00:00Z",
	});
	await semerOrg({
		slug: "mesure-hors-na",
		siren: "333333333",
		dept: "75",
		effectif: 500,
		domain: "hors-na.example",
		lat: 48.85,
		lon: 2.35,
		source: "sirene-hors-na",
	});

	const url = process.env.DATABASE_URL;
	if (!url) throw new Error("DATABASE_URL requis : le lanceur de tests fournit une base jetable");

	execFileSync(TSX, [SCRIPT, `--out=${relative(RACINE, SORTIE)}`], {
		env: { ...process.env, RADAR_MESURE_DB_URL: url },
		stdio: "pipe",
	});

	const rapport = readFileSync(SORTIE, "utf8");
	const debut = rapport.indexOf(TITRE_NA);
	assert.notEqual(debut, -1, "section Nouvelle-Aquitaine absente du rapport");
	const fin = rapport.indexOf("## Méthode", debut);
	const section = rapport.slice(debut, fin === -1 ? undefined : fin);

	assert.ok(
		section.includes("| industrie | 1 | 1 | 1 | 1 | 1 | 1 | 1 |"),
		`la ligne industrie doit compter une seule org courante NA :\n${section}`,
	);
	for (const secteur of ["agroalimentaire", "construction", "commerce"]) {
		assert.ok(
			section.includes(`| ${secteur} | 0 | 0 | 0 | 0 | 0 | 0 | 0 |`),
			`secteur ${secteur} : aucune ligne semée ne doit apparaître`,
		);
	}
	for (const champ of ["domaine", "siren", "code_postal", "geo"]) {
		assert.ok(
			section.includes(`| industrie | ${champ} | sirene-courant | 1 |`),
			`provenance ${champ} de l'org courante absente`,
		);
	}
	assert.ok(!section.includes("sirene-archive"), "la version archivée ne doit pas être comptée");
	assert.ok(!section.includes("sirene-hors-na"), "l'organisation hors NA ne doit pas être comptée");
});
