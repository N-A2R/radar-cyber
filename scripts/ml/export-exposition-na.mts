/**
 * Export ML des signaux d’exposition cyber par organisation de
 * Nouvelle-Aquitaine : une ligne NDJSON par org du périmètre, signaux
 * agrégés en quelques requêtes groupées (jamais une requête par org).
 *
 * Périmètre : département NA (`isNaDepartment`) ET (domaine non nul OU
 * effectif_min >= --min-effectif). Les racines de domaines sont calculées
 * en JS (`domaineRacine`, eTLD+1) puis réinjectées en SQL pour les
 * rattachements TLS/CTI. Une org sans domaine sort avec `domaines: []` et
 * `domaine_racine: null`, sans interrompre l’export.
 *
 * Usage : tsx scripts/ml/export-exposition-na.mts [--out-dir out/ml]
 *         [--min-effectif 50]
 */
import { join } from "node:path";
import { pool, closePools } from "../../apps/api/src/db.js";
import { DEPT_LABELS } from "../../apps/api/src/collectors/relevance.js";
import { isNaDepartment } from "../../apps/api/src/leaks/by-domain.js";
import { domaineRacine, normalizeDomainValue } from "../../apps/api/src/match/domaine.js";
import { ecrireManifeste, ecrireNdjson, jourISO } from "./lib/io.js";

// Codes et libellés NA dérivés de DEPT_LABELS, filtrés par isNaDepartment
// (aucune liste recopiée à la main).
const CODES_NA = Object.keys(DEPT_LABELS).filter((code) => isNaDepartment(code));
const LABELS_NA = [...new Set(Object.values(DEPT_LABELS).filter((label) => isNaDepartment(label)))];

// Périmètre SQL : codes INSEE, ou libellé plié (minuscules, sans accents,
// comme `fold` dans by-domain.ts) égal à un libellé NA.
const PERIMETRE_SQL = `
SELECT o.id, o.name AS nom, o.dept AS departement,
       COALESCE(o.secteur, o.sector) AS secteur, o.effectif_min, o.domain
FROM org o
WHERE (o.dept = ANY($1::text[])
       OR translate(btrim(lower(o.dept)),
                    'àáâãäåàáâãäåççèéêëèéêëìíîïìíîïññòóôõöøùúûüùúûüýýÿÿ',
                    'aaaaaaaaaaaacceeeeeeeeeeiiiiiiiinnoooooooooouuuuuuuuuyyyy') = ANY($2::text[]))
  AND (o.domain IS NOT NULL OR o.effectif_min >= $3)
ORDER BY o.id`.trim();

type OrgRow = {
	id: number;
	nom: string;
	departement: string | null;
	secteur: string | null;
	effectif_min: number | null;
	domain: string | null;
};

/** Ligne org en cours d’enrichissement (compteurs à 0, risques à null). */
type Enregist = {
	org_id: number;
	nom: string;
	departement: string | null;
	secteur: string | null;
	effectif_min: number | null;
	domaine_racine: string | null;
	domaines: Set<string>;
	racines: Set<string>;
	tls_sous_domaines: number;
	tls_certificats_suspects: number;
	cti_indicateurs: number;
	fuites: number;
	"rançongiciels": number;
	risque_score: number | null;
	risque_probabilite: number | null;
	services_exposes: number | null;
	epss_max: number | null;
};

/** Parse `--out-dir` (défaut out/ml) et `--min-effectif` (défaut 50). */
function analyserArguments(argv: string[]): { outDir: string; minEffectif: number } {
	let outDir = "out/ml";
	let minEffectif = 50;
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "--out-dir" || arg === "--min-effectif") {
			const valeur = argv[i + 1];
			if (valeur === undefined) throw new Error(`argument ${arg} sans valeur`);
			i += 1;
			if (arg === "--out-dir") {
				outDir = valeur;
			} else {
				if (!/^\d+$/.test(valeur)) throw new Error(`--min-effectif invalide : ${valeur}`);
				minEffectif = Number(valeur);
			}
		} else if (arg === "--help" || arg === "-h") {
			console.log("Usage : tsx scripts/ml/export-exposition-na.mts [--out-dir out/ml] [--min-effectif 50]");
			process.exit(0);
		} else {
			throw new Error(`argument inconnu : ${arg}`);
		}
	}
	return { outDir, minEffectif };
}

async function principal(): Promise<void> {
	const debut = Date.now();
	const { outDir, minEffectif } = analyserArguments(process.argv.slice(2));

	// 1. Orgs du périmètre.
	const orgs = (await pool.query<OrgRow>(PERIMETRE_SQL, [CODES_NA, LABELS_NA, minEffectif])).rows;
	const enregistrements = new Map<number, Enregist>();
	for (const org of orgs) {
		const domaines = new Set<string>();
		const normalise = normalizeDomainValue(org.domain);
		if (normalise !== null) domaines.add(normalise);
		const racine = domaineRacine(org.domain);
		enregistrements.set(org.id, {
			org_id: org.id,
			nom: org.nom,
			departement: org.departement,
			secteur: org.secteur,
			effectif_min: org.effectif_min,
			domaine_racine: racine,
			domaines,
			racines: new Set(racine === null ? [] : [racine]),
			tls_sous_domaines: 0,
			tls_certificats_suspects: 0,
			cti_indicateurs: 0,
			fuites: 0,
			"rançongiciels": 0,
			risque_score: null,
			risque_probabilite: null,
			services_exposes: null,
			epss_max: null,
		});
	}
	const orgIds = orgs.map((org) => org.id);

	// 2. Domaines DNS rattachés aux orgs du périmètre (une requête groupée).
	const dns = (
		await pool.query<{ domain: string; org_ids: number[] }>(
			"SELECT domain, org_ids FROM dns_domaine WHERE org_ids && $1::int[] ORDER BY domain",
			[orgIds],
		)
	).rows;
	for (const ligne of dns) {
		const normalise = normalizeDomainValue(ligne.domain);
		if (normalise === null) continue;
		const racine = domaineRacine(ligne.domain);
		for (const orgId of ligne.org_ids ?? []) {
			const enreg = enregistrements.get(orgId);
			if (enreg === undefined) continue;
			enreg.domaines.add(normalise);
			if (racine !== null) {
				enreg.racines.add(racine);
				enreg.domaine_racine ??= racine;
			}
		}
	}

	// 3. Signaux rattachés par racine : TLS (2 tables) et CTI. Les paires
	// (org_id, racine) calculées en JS sont passées en un seul paramètre.
	const pairesOrg: number[] = [];
	const pairesRacine: string[] = [];
	for (const enreg of enregistrements.values()) {
		for (const racine of enreg.racines) {
			pairesOrg.push(enreg.org_id);
			pairesRacine.push(racine);
		}
	}
	if (pairesOrg.length > 0) {
		// `domaine = racine OR domaine LIKE '%.' || racine` ≡ égalité avec l’un
		// des suffixes de `domaine` découpés aux points : la jointure reste une
		// égalité (hash join), au lieu d’un OR de LIKE qui force un produit
		// cartésien lent.
		const suffixes = (table: string, colonne: string): string => `
SELECT r.org_id, count(DISTINCT x.id)::int AS n
FROM (SELECT x.id, substring(d from g) AS cand
      FROM (SELECT id, lower(${colonne}) AS d FROM ${table}) x,
           LATERAL generate_series(1, length(x.d)) AS g
      WHERE g = 1 OR substring(x.d from g - 1 for 1) = '.') x
JOIN unnest($1::int[], $2::text[]) AS r(org_id, racine) ON r.racine = x.cand
GROUP BY r.org_id`.trim();
		const motifs: { sql: string; champ: "tls_sous_domaines" | "tls_certificats_suspects" | "cti_indicateurs" }[] = [
			{ sql: suffixes("ct_sous_domaine", "domaine"), champ: "tls_sous_domaines" },
			{ sql: suffixes("ct_certificat_suspect", "domaine"), champ: "tls_certificats_suspects" },
			{ sql: suffixes("indicator", "value"), champ: "cti_indicateurs" },
		];
		for (const { sql, champ } of motifs) {
			const lignes = (await pool.query<{ org_id: number; n: number }>(sql, [pairesOrg, pairesRacine])).rows;
			for (const ligne of lignes) {
				const enreg = enregistrements.get(ligne.org_id);
				if (enreg !== undefined) enreg[champ] = ligne.n;
			}
		}
	}

	// 4. Fuites et rançongiciels : comptages directs par org.
	const comptages: [string, "fuites" | "rançongiciels"][] = [
		["SELECT org_id, count(*)::int AS n FROM fuite_org WHERE org_id = ANY($1::int[]) GROUP BY org_id", "fuites"],
		[
			"SELECT org_id, count(*)::int AS n FROM ransomware_victim WHERE org_id = ANY($1::int[]) GROUP BY org_id",
			"rançongiciels",
		],
	];
	for (const [sql, champ] of comptages) {
		const lignes = (await pool.query<{ org_id: number; n: number }>(sql, [orgIds])).rows;
		for (const ligne of lignes) {
			const enreg = enregistrements.get(ligne.org_id);
			if (enreg !== undefined) enreg[champ] = ligne.n;
		}
	}

	// 5. Risque : une ligne par org (PK org_id dans org_risk_score).
	const risques = (
		await pool.query<{
			org_id: number;
			risque_score: number | null;
			risque_probabilite: number | null;
			services_exposes: number | null;
			epss_max: number | null;
		}>(
			"SELECT org_id, score AS risque_score, probability AS risque_probabilite, exposed_services AS services_exposes, epss_max FROM org_risk_score WHERE org_id = ANY($1::int[])",
			[orgIds],
		)
	).rows;
	for (const ligne of risques) {
		const enreg = enregistrements.get(ligne.org_id);
		if (enreg !== undefined) {
			enreg.risque_score = ligne.risque_score;
			enreg.risque_probabilite = ligne.risque_probabilite;
			enreg.services_exposes = ligne.services_exposes;
			enreg.epss_max = ligne.epss_max;
		}
	}

	// 6. Lignes NDJSON + totaux. `expose` = au moins un signal > 0.
	const collecteLe = jourISO();
	const totaux = {
		tls_sous_domaines: 0,
		tls_certificats_suspects: 0,
		cti_indicateurs: 0,
		fuites: 0,
		"rançongiciels": 0,
		services_exposes: 0,
	};
	const maxima = { risque_score: 0, risque_probabilite: 0, epss_max: 0 };
	let nombreExposees = 0;
	let nombreSansDomaine = 0;

	function* lignesNdjson(): Generator<string> {
		for (const enreg of enregistrements.values()) {
			const expose =
				enreg.tls_sous_domaines > 0 ||
				enreg.tls_certificats_suspects > 0 ||
				enreg.cti_indicateurs > 0 ||
				enreg.fuites > 0 ||
				enreg["rançongiciels"] > 0 ||
				(enreg.services_exposes ?? 0) > 0 ||
				(enreg.risque_probabilite ?? 0) > 0 ||
				(enreg.risque_score ?? 0) > 0 ||
				(enreg.epss_max ?? 0) > 0;
			if (expose) nombreExposees += 1;
			if (enreg.domaine_racine === null) nombreSansDomaine += 1;
			totaux.tls_sous_domaines += enreg.tls_sous_domaines;
			totaux.tls_certificats_suspects += enreg.tls_certificats_suspects;
			totaux.cti_indicateurs += enreg.cti_indicateurs;
			totaux.fuites += enreg.fuites;
			totaux["rançongiciels"] += enreg["rançongiciels"];
			totaux.services_exposes += enreg.services_exposes ?? 0;
			maxima.risque_score = Math.max(maxima.risque_score, enreg.risque_score ?? 0);
			maxima.risque_probabilite = Math.max(maxima.risque_probabilite, enreg.risque_probabilite ?? 0);
			maxima.epss_max = Math.max(maxima.epss_max, enreg.epss_max ?? 0);
			yield JSON.stringify({
				org_id: enreg.org_id,
				nom: enreg.nom,
				departement: enreg.departement,
				secteur: enreg.secteur,
				effectif_min: enreg.effectif_min,
				domaine_racine: enreg.domaine_racine,
				domaines: [...enreg.domaines].sort(),
				tls_sous_domaines: enreg.tls_sous_domaines,
				tls_certificats_suspects: enreg.tls_certificats_suspects,
				cti_indicateurs: enreg.cti_indicateurs,
				fuites: enreg.fuites,
				"rançongiciels": enreg["rançongiciels"],
				risque_score: enreg.risque_score,
				risque_probabilite: enreg.risque_probabilite,
				services_exposes: enreg.services_exposes,
				epss_max: enreg.epss_max,
				expose,
				collecte_le: collecteLe,
			});
		}
	}

	const nomFichier = `exposition-na-${collecteLe}.ndjson`;
	const ecriture = await ecrireNdjson(join(outDir, nomFichier), lignesNdjson());
	const dureeMs = Date.now() - debut;

	const manifeste = {
		genere_le: collecteLe,
		collecte_le: collecteLe,
		perimetre_sql: PERIMETRE_SQL,
		parametres: { codes_departement_na: CODES_NA, min_effectif: minEffectif },
		nombre_orgs: enregistrements.size,
		nombre_exposees: nombreExposees,
		nombre_sans_domaine: nombreSansDomaine,
		totaux_par_signal: totaux,
		signaux_continus_max: maxima,
		fichier: nomFichier,
		lignes: ecriture.lignes,
		octets: ecriture.octets,
		sha256: ecriture.sha256,
		duree_ms: dureeMs,
	};
	ecrireManifeste(join(outDir, `exposition-na-${collecteLe}.manifeste.json`), manifeste);

	console.log(
		`exposition-na : ${ecriture.lignes} lignes, ${nombreExposees} exposées, ` +
			`${dureeMs} ms, ${ecriture.octets} octets, sha256=${ecriture.sha256}`,
	);
	console.log(`totaux par signal : ${JSON.stringify(totaux)}`);
	console.log(`maxima continus : ${JSON.stringify(maxima)} ; sans domaine : ${nombreSansDomaine}`);
}

try {
	await principal();
} catch (erreur) {
	console.error(erreur instanceof Error ? erreur.message : erreur);
	process.exitCode = 1;
} finally {
	await closePools();
}
