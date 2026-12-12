/**
 * Contre-épreuves du référentiel entreprises NA (lecture seule).
 *
 * Valide tout import/enrichissement du référentiel par deux familles de
 * preuves, toutes exécutées contre la base vive :
 *
 *  1. invariants SQL : format et checksum des SIREN, unicité, appariement
 *     entity_code/entity_source, tranches d'effectif connues, géo dans la
 *     bbox France, forme des domaines, champs noyau du périmètre ≥ 50 ;
 *  2. corpus témoin : des entreprises SIRENE réelles (externes à la base)
 *     doivent rester présentes, rattachées au bon département ; un SIREN
 *     synthétique au checksum invalide doit rester absent.
 *
 * Chaque épreuve rend PASS / WARN / FAIL. Le code de sortie vaut 1 dès qu'une
 * épreuve FAIL, ce qui en fait un garde-fou utilisable en CI.
 *
 *   DATABASE_URL=postgres://radar:radar@localhost:5433/radar \
 *     apps/api/node_modules/.bin/tsx scripts/verifie-referentiel-na.mts
 *   ... --json=bench/results/contre-epreuves-referentiel.json
 *
 * Aucune écriture : uniquement des SELECT.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { closePools, query } from "../apps/api/src/db.js";

const CORPUS = fileURLToPath(new URL("../bench/referentiel/corpus-temoin-na.json", import.meta.url));
const argJson = process.argv.find((a) => a.startsWith("--json="))?.slice("--json=".length) ?? null;

/** Départements de Nouvelle-Aquitaine. */
const NA_DEPTS = ["16", "17", "19", "23", "24", "33", "40", "47", "64", "79", "86", "87"];

/**
 * Tranches SIRENE importées dans `effectif_min` : les bornes basses de
 * `TRANCHE_EFFECTIF_MIN` (scripts/sirene-commun.mts), 53 = 10 000 inclus.
 * La tranche 00 (« 0 salarié ») reste hors liste : des 0 historiques existent
 * en base sans provenance établie, ils restent comptés comme anomalie connue.
 */
const TRANCHES = [1, 3, 6, 10, 20, 50, 100, 200, 250, 500, 1000, 2000, 5000, 10000];

type Verdict = "PASS" | "WARN" | "FAIL";
type Epreuve = { id: string; libelle: string; attendu: string; mesure: string; verdict: Verdict };

const epreuves: Epreuve[] = [];

function consigner(id: string, libelle: string, attendu: string, mesure: number | string, verdict: Verdict): void {
	epreuves.push({ id, libelle, attendu, mesure: String(mesure), verdict });
}

function verdict(n: number, seuil = 0): Verdict {
	return n > seuil ? "FAIL" : "PASS";
}

async function nombre(texte: string, parametres: unknown[] = []): Promise<number> {
	const { rows } = await query<{ n: string | number }>(texte, parametres);
	return Number(rows[0]?.n ?? 0);
}

/** Somme de contrôle Luhn, en SQL, sur les SIREN numériques à 9 chiffres. */
const SQL_LUHN = `
	WITH d AS (
	  SELECT o.id, u.ord, u.d::int AS d
	    FROM org o, unnest(regexp_split_to_array(o.siren, '')) WITH ORDINALITY AS u(d, ord)
	   WHERE o.siren ~ '^[0-9]{9}$'
	), s AS (
	  SELECT id, sum(CASE WHEN ord % 2 = 0
	                     THEN (CASE WHEN 2 * d > 9 THEN 2 * d - 9 ELSE 2 * d END)
	                     ELSE d END) AS total
	    FROM d GROUP BY id
	)
	SELECT count(*) AS n FROM s WHERE total % 10 <> 0`;

async function main(): Promise<void> {
	const corpus = JSON.parse(readFileSync(CORPUS, "utf8")) as {
		baseline: { presents: number; presentsGe50: number; presentsDeptOk: number };
		connus?: Record<string, number>;
		positifs: { siren: string; dept: string | null; effectifMin: number | null }[];
		negatifs: { siren: string; raison?: string }[];
	};

	/**
	 * Défaut d'héritage documenté : tant que la mesure ne dépasse pas le
	 * plafond connu du corpus, l'épreuve est un WARN (pas un PASS menteur) ;
	 * toute hausse est un FAIL, donc une régression est bloquante.
	 */
	const verdictConnu = (id: string, n: number): Verdict => {
		const plafond = corpus.connus?.[id] ?? 0;
		if (n > plafond) return "FAIL";
		return n === 0 ? "PASS" : "WARN";
	};

	// 1. Forme des SIREN : un slug dans la colonne siren n'est pas un SIREN.
	const sirenMauvaisFormat = await nombre(
		"SELECT count(*) AS n FROM org WHERE siren IS NOT NULL AND siren !~ '^[0-9]{9}$'",
	);
	consigner("siren-format", "SIREN non nuls au format 9 chiffres", "0", sirenMauvaisFormat, verdictConnu("siren-format", sirenMauvaisFormat));

	// 2. Checksum : un SIREN invalide au sens Luhn ne peut pas être réel.
	const sirenLuhn = await nombre(SQL_LUHN);
	consigner("siren-luhn", "SIREN numériques au checksum Luhn valide", "0 invalide", sirenLuhn, verdictConnu("siren-luhn", sirenLuhn));

	// 3. Unicité : un SIREN identifie une seule organisation.
	const sirenDoublons = await nombre(
		"SELECT count(*) AS n FROM (SELECT siren FROM org WHERE siren IS NOT NULL GROUP BY siren HAVING count(*) > 1) x",
	);
	consigner("siren-unique", "SIREN sans doublon", "0", sirenDoublons, verdict(sirenDoublons));

	// 4. entity_code et entity_source vont ensemble.
	const appariement = await nombre(
		"SELECT count(*) AS n FROM org WHERE (entity_code IS NULL) <> (entity_source IS NULL)",
	);
	consigner("entity-appariement", "entity_code et entity_source présents ensemble", "0", appariement, verdictConnu("entity-appariement", appariement));

	// 5. Tranches d'effectif : seules les bornes SIRENE connues sont admises.
	const tranches = TRANCHES.join(",");
	const effectifsInconnus = await nombre(
		`SELECT count(*) AS n FROM org WHERE effectif_min IS NOT NULL AND effectif_min NOT IN (${tranches})`,
	);
	consigner("effectif-tranches", "effectif_min dans les tranches SIRENE connues", "0", effectifsInconnus, verdictConnu("effectif-tranches", effectifsInconnus));

	// 6. Géo : coordonnées dans la bbox métropole quand elles existent.
	const geoHors = await nombre(
		"SELECT count(*) AS n FROM org WHERE lat IS NOT NULL AND (lat NOT BETWEEN 41 AND 51.5 OR lon NOT BETWEEN -5.5 AND 10)",
	);
	consigner("geo-bbox", "Coordonnées dans la bbox France métropolitaine", "0", geoHors, verdict(geoHors));

	// 7. Domaine : stocké nu (sans schéma, majuscule, slash ni espace).
	const domainesMalFormes = await nombre(
		"SELECT count(*) AS n FROM org WHERE domain IS NOT NULL AND (domain ~ '^https?://' OR domain ~ '[A-Z]' OR domain ~ '[/ ]')",
	);
	consigner("domain-forme", "Domaines stockés nus", "0", domainesMalFormes, verdict(domainesMalFormes));

	// 8. Noyau du périmètre ≥ 50 salariés : secteur, département, géo.
	const noyauManquant = await nombre(
		`SELECT count(*) AS n FROM org
		  WHERE kind = 'entreprise' AND effectif_min >= 50
		    AND (sector IS NULL OR dept IS NULL OR lat IS NULL OR lon IS NULL)`,
	);
	consigner("ge50-noyau", "≥50 salariés : secteur, département et géo remplis", "0", noyauManquant, verdict(noyauManquant));

	// 9. Corpus témoin positif : des entreprises SIRENE réelles restent présentes,
	//    au bon département ; aucun SIREN synthétique invalide n'apparaît.
	const valeurs = corpus.positifs
		.map((p, i) => `(${i},${p.siren === null ? "NULL" : `'${p.siren.replace(/'/g, "''")}'`},${p.dept === null ? "NULL" : `'${p.dept.replace(/'/g, "''")}'`},${p.effectifMin ?? "NULL"})`)
		.join(",");
	const temoin = (
		await query<{ n: string; presents: string; ge50: string; presents_ge50: string; dept_ok: string }>(
			`WITH c(i, siren, dept, eff) AS (VALUES ${valeurs}),
			      m AS (
			        SELECT c.*, EXISTS (SELECT 1 FROM org o WHERE o.siren = c.siren) AS present,
			               EXISTS (SELECT 1 FROM org o WHERE o.siren = c.siren AND o.dept = c.dept) AS dept_ok
			          FROM c
			      )
			 SELECT count(*) AS n,
			        count(*) FILTER (WHERE present) AS presents,
			        count(*) FILTER (WHERE eff >= 50) AS ge50,
			        count(*) FILTER (WHERE eff >= 50 AND present) AS presents_ge50,
			        count(*) FILTER (WHERE dept_ok) AS dept_ok
			   FROM m`,
		)
	).rows[0];
	const presents = Number(temoin?.presents ?? 0);
	const presentsGe50 = Number(temoin?.presents_ge50 ?? 0);
	const presentsDeptOk = Number(temoin?.dept_ok ?? 0);
	consigner(
		"temoin-presents",
		"Corpus témoin : entreprises SIRENE encore présentes",
		`≥ ${corpus.baseline.presents}`,
		presents,
		presents >= corpus.baseline.presents ? "PASS" : "FAIL",
	);
	consigner(
		"temoin-ge50",
		"Corpus témoin : entreprises ≥ 50 salariés encore présentes",
		`≥ ${corpus.baseline.presentsGe50}`,
		presentsGe50,
		presentsGe50 >= corpus.baseline.presentsGe50 ? "PASS" : "FAIL",
	);
	consigner(
		"temoin-dept",
		"Corpus témoin : département du siège conservé",
		`≥ ${corpus.baseline.presentsDeptOk}`,
		presentsDeptOk,
		presentsDeptOk >= corpus.baseline.presentsDeptOk ? "PASS" : "FAIL",
	);
	for (const negatif of corpus.negatifs) {
		const present = await nombre("SELECT count(*) AS n FROM org WHERE siren = $1", [negatif.siren]);
		consigner(
			`temoin-negatif-${negatif.siren}`,
			`Corpus témoin : SIREN invalide ${negatif.siren} absent`,
			"0",
			present,
			verdict(present),
		);
	}

	// 10. Photographie de couverture du périmètre NA ≥ 50 (avant/après import).
	const couverture = (
		await query<Record<string, string>>(
			`SELECT count(*)::text AS n,
			        count(*) FILTER (WHERE siren IS NOT NULL)::text AS siren,
			        count(*) FILTER (WHERE domain IS NOT NULL)::text AS domain,
			        count(*) FILTER (WHERE sector IS NOT NULL)::text AS secteur,
			        count(*) FILTER (WHERE lat IS NOT NULL AND lon IS NOT NULL)::text AS geo
			   FROM org
			  WHERE kind = 'entreprise' AND effectif_min >= 50 AND dept = ANY($1)`,
			[NA_DEPTS],
		)
	).rows[0] as Record<string, string>;
	const n = Number(couverture.n);
	const taux = (v: string): number => (n === 0 ? 0 : Number(v) / n);
	console.log(`\nCouverture NA ≥ 50 salariés : ${n} entreprises`);
	console.log(`  SIREN ${(taux(couverture.siren) * 100).toFixed(2)} % | domaine ${(taux(couverture.domain) * 100).toFixed(2)} % | secteur ${(taux(couverture.secteur) * 100).toFixed(2)} % | géo ${(taux(couverture.geo) * 100).toFixed(2)} %`);

	// Affichage et verdict global.
	console.log("\nContre-épreuves du référentiel NA");
	for (const e of epreuves) {
		console.log(`  [${e.verdict}] ${e.id.padEnd(22)} ${e.libelle} — mesuré ${e.mesure} (attendu ${e.attendu})`);
	}
	const echecs = epreuves.filter((e) => e.verdict === "FAIL").length;
	console.log(`\n${epreuves.length - echecs}/${epreuves.length} épreuves PASS, ${echecs} FAIL`);

	if (argJson) {
		// Un chemin absolu est un chemin, pas une ressource du dépôt : le
		// préfixer par `../` écrivait dans un dossier inexistant.
		writeFileSync(
			isAbsolute(argJson) ? argJson : fileURLToPath(new URL(`../${argJson}`, import.meta.url)),
			JSON.stringify({ genereLe: new Date().toISOString(), couvertureNa50: { n, ...couverture }, epreuves }, null, 2),
			"utf8",
		);
		console.log(`rapport JSON écrit : ${argJson}`);
	}
	if (echecs > 0) process.exitCode = 1;
}

main()
	.catch((error: unknown) => {
		console.error(error);
		process.exitCode = 2;
	})
	.finally(() => closePools());
