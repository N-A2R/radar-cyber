/**
 * Export CTI rééquilibré 30 % Nouvelle-Aquitaine / 70 % hors-NA.
 *
 * Candidats depuis `org`, groupe anti-fuite = premier domaine racine
 * (`organizationRoots`), déduplication par groupe, rééquilibrage par
 * `equilibrer`, split train/eval par groupe (`splitDe`). Toutes les
 * features sont lues en une seule requête agrégée (`= ANY($1)`) pour les
 * organisations retenues. Lecture seule sur la base.
 *
 * Usage : tsx scripts/ml/export-cti-equilibre.mts
 *   [--seed radar-ml-v2] [--part-na 0.3] [--part-eval 0.2] [--out-dir out/ml]
 */
import { join } from "node:path";
import { pool, closePools } from "../../apps/api/src/db.js";
import { isNaDepartment, organizationRoots } from "../../apps/api/src/leaks/by-domain.js";
import { DEPT_LABELS } from "../../apps/api/src/collectors/relevance.js";
import {
	dedupliquerParGroupe,
	equilibrer,
	geographie,
	splitDe,
	verifierAntiFuite,
	type Geography,
	type Split,
} from "./lib/dataset.js";
import { ecrireManifeste, ecrireNdjson, jourISO } from "./lib/io.js";

type Options = { seed: string; partNA: number; partEval: number; outDir: string };

function analyserArgs(argv: string[]): Options {
	const options: Options = {
		seed: "radar-ml-v2",
		partNA: 0.3,
		partEval: 0.2,
		outDir: "out/ml",
	};
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		const valeur = (): string => {
			const v = argv[i + 1];
			if (v === undefined) throw new Error(`argument sans valeur : ${arg}`);
			i += 1;
			return v;
		};
		if (arg === "--seed") options.seed = valeur();
		else if (arg === "--part-na") options.partNA = Number(valeur());
		else if (arg === "--part-eval") options.partEval = Number(valeur());
		else if (arg === "--out-dir") options.outDir = valeur();
		else throw new Error(`argument inconnu : ${arg}`);
	}
	if (!(options.partNA > 0 && options.partNA < 1)) {
		throw new Error("--part-na doit être strictement entre 0 et 1");
	}
	if (!(options.partEval >= 0 && options.partEval <= 1)) {
		throw new Error("--part-eval doit être entre 0 et 1");
	}
	return options;
}

type Candidat = {
	id: number;
	slug: string | null;
	name: string | null;
	dept: string | null;
	sector: string | null;
	effectif_min: number | null;
	domain: string | null;
	website: string | null;
	groupe: string;
	domaineRacine: string | null;
	geographie: Geography;
};

/**
 * Candidats org. Le pré-filtre SQL est un sur-ensemble des éligibles
 * (codes INSEE NA connus via DEPT_LABELS : les départements hors codes NA,
 * y compris libellés en toutes lettres, passent tous) ; la classification
 * exacte NA/hors-NA et le critère NA (domaine ou effectif) sont appliqués
 * ensuite en JS via `geographie`/`isNaDepartment`.
 */
async function lireCandidats(): Promise<Candidat[]> {
	const codesNA = Object.keys(DEPT_LABELS);
	const { rows } = await pool.query<{
		id: number;
		slug: string | null;
		name: string | null;
		dept: string | null;
		sector: string | null;
		effectif_min: number | null;
		domain: string | null;
		website: string | null;
	}>(
		`SELECT id, slug, name, dept, sector, effectif_min, domain, website
		   FROM org
		  WHERE dept IS NOT NULL AND dept <> ''
		    AND (dept <> ALL($1::text[]) OR domain IS NOT NULL OR effectif_min IS NOT NULL)`,
		[codesNA],
	);
	const candidats: Candidat[] = [];
	for (const row of rows) {
		const geo = geographie(row.dept);
		if (geo === null) continue;
		if (geo === "NA" && row.domain === null && row.effectif_min === null) continue;
		const racine = organizationRoots({
			id: row.id,
			department: row.dept,
			domain: row.domain,
			website: row.website,
		})[0] ?? null;
		candidats.push({
			...row,
			groupe: racine ?? `org:${row.id}`,
			domaineRacine: racine,
			geographie: geo,
		});
	}
	return candidats;
}

type Features = {
	org_id: number;
	// nb_dns_domaines est calculé par la requête mais seule la liste
	// `domaines` (domaine org + dns_domaine) est écrite dans le NDJSON.
	nb_dns_domaines: number;
	domaines: string[];
	tls_sous_domaines: number;
	tls_certificats_suspects: number;
	cti_indicateurs: number;
	fuites: number;
	rancongiciels: number;
	risque_score: number | null;
	risque_probabilite: number | null;
	services_exposes: number | null;
	epss_max: number | null;
};

/**
 * Une requête agrégée pour toutes les organisations retenues : les couples
 * (org_id, racine) arrivent en tableaux alignés ($1, $2), les features
 * DNS/TLS/CTI/fuites/ransom/risk sont des sous-requêtes corrélées sur
 * cette CTE — jamais une requête par ligne.
 */
async function lireFeatures(
	lignes: { id: number; domaineRacine: string | null }[],
): Promise<Map<number, Features>> {
	const { rows } = await pool.query<Features & { org_id: number }>(
		`WITH retenues AS (
		   SELECT * FROM unnest($1::integer[], $2::text[]) AS t(org_id, racine)
		 )
		 SELECT r.org_id,
		        (SELECT count(*)::integer FROM dns_domaine dd
		          WHERE r.org_id = ANY(dd.org_ids)) AS nb_dns_domaines,
		        COALESCE((SELECT array_agg(d ORDER BY d) FROM (
		            SELECT DISTINCT d FROM (
		              SELECT o.domain AS d FROM org o WHERE o.id = r.org_id
		              UNION
		              SELECT dd.domain FROM dns_domaine dd
		               WHERE r.org_id = ANY(dd.org_ids)
		            ) s WHERE d IS NOT NULL
		          ) u), ARRAY[]::text[]) AS domaines,
		        (SELECT count(*)::integer FROM ct_sous_domaine c
		          WHERE c.domaine = r.racine OR c.domaine LIKE '%.' || r.racine)
		          AS tls_sous_domaines,
		        (SELECT count(*)::integer FROM ct_certificat_suspect c
		          WHERE c.domaine = r.racine OR c.domaine LIKE '%.' || r.racine)
		          AS tls_certificats_suspects,
		        (SELECT count(*)::integer FROM indicator i
		          WHERE i.value = r.racine OR i.value LIKE '%.' || r.racine)
		          AS cti_indicateurs,
		        (SELECT count(*)::integer FROM fuite_org f
		          WHERE f.org_id = r.org_id) AS fuites,
		        (SELECT count(*)::integer FROM ransomware_victim v
		          WHERE v.org_id = r.org_id) AS rancongiciels,
		        rs.score AS risque_score,
		        rs.probability AS risque_probabilite,
		        rs.exposed_services AS services_exposes,
		        rs.epss_max AS epss_max
		   FROM retenues r
		   LEFT JOIN org_risk_score rs ON rs.org_id = r.org_id`,
		[
			lignes.map((l) => l.id),
			lignes.map((l) => l.domaineRacine),
		],
	);
	return new Map(rows.map((row) => [Number(row.org_id), row]));
}

async function principal(): Promise<void> {
	const options = analyserArgs(process.argv.slice(2));
	const { seed, partNA, partEval, outDir } = options;

	const candidats = await lireCandidats();
	const disponiblesAvant: Record<Geography, number> = { NA: 0, HORS_NA: 0 };
	const classesParGroupe = new Map<string, Set<Geography>>();
	for (const c of candidats) {
		disponiblesAvant[c.geographie] += 1;
		const classes = classesParGroupe.get(c.groupe) ?? new Set<Geography>();
		classes.add(c.geographie);
		classesParGroupe.set(c.groupe, classes);
	}
	const dedupliques = dedupliquerParGroupe(candidats, seed, (l) => l.groupe);
	const disponiblesApres: Record<Geography, number> = { NA: 0, HORS_NA: 0 };
	for (const l of dedupliques) disponiblesApres[l.geographie] += 1;
	const groupesPartages = [...classesParGroupe.values()].filter(
		(classes) => classes.size > 1,
	).length;
	const groupesMultiOrgs = candidats.length - classesParGroupe.size;
	const equilibrage = equilibrer({
		lignes: dedupliques,
		seed,
		partNA,
		cle: (l) => l.groupe,
		geographie: (l) => l.geographie,
	});
	const retenues = equilibrage.lignes;

	const features = await lireFeatures(retenues);

	const lignes: Record<string, unknown>[] = retenues.map((org) => {
		const f = features.get(org.id);
		if (!f) throw new Error(`features absentes pour org ${org.id}`);
		const split: Split = splitDe(org.groupe, seed, partEval);
		return {
			org_id: org.id,
			nom: org.name,
			slug: org.slug,
			groupe: org.groupe,
			geographie: org.geographie,
			split,
			departement: org.dept,
			secteur: org.sector,
			effectif_min: org.effectif_min,
			domaine_racine: org.domaineRacine,
			domaines: f.domaines ?? [],
			tls_sous_domaines: Number(f.tls_sous_domaines),
			tls_certificats_suspects: Number(f.tls_certificats_suspects),
			cti_indicateurs: Number(f.cti_indicateurs),
			fuites: Number(f.fuites),
			"rançongiciels": Number(f.rancongiciels),
			risque_score: f.risque_score,
			risque_probabilite: f.risque_probabilite,
			services_exposes: f.services_exposes ?? 0,
			epss_max: f.epss_max,
		};
	});

	const antiFuite = verifierAntiFuite(
		lignes.map((l) => ({
			groupe: l.groupe as string,
			geographie: l.geographie as Geography,
			split: l.split as Split,
		})),
	);
	const parSplit: Record<Split, number> = { train: 0, eval: 0 };
	for (const l of lignes) parSplit[l.split as Split] += 1;

	const cheminNdjson = join(outDir, "cti-equilibre.ndjson");
	const ecriture = await ecrireNdjson(
		cheminNdjson,
		lignes.map((l) => JSON.stringify(l)),
	);

	const manifeste = {
		seed,
		part_na_visee: equilibrage.partNAVisee,
		part_na_atteinte: equilibrage.partNA,
		part_eval: partEval,
		// Candidats par classe AVANT déduplication par groupe.
		disponibles: disponiblesAvant,
		// Pool par classe après déduplication (ce que voit equilibrer).
		disponibles_apres_dedup: equilibrage.disponibles,
		// Lignes réellement écrites par classe APRÈS équilibrage.
		retenues: equilibrage.retenues,
		deduplication: {
			avant: disponiblesAvant,
			apres: disponiblesApres,
			ecartees: {
				NA: disponiblesAvant.NA - disponiblesApres.NA,
				HORS_NA: disponiblesAvant.HORS_NA - disponiblesApres.HORS_NA,
				total:
					disponiblesAvant.NA -
					disponiblesApres.NA +
					(disponiblesAvant.HORS_NA - disponiblesApres.HORS_NA),
			},
			groupes_partages: groupesPartages,
			lignes_multi_orgs: groupesMultiOrgs,
			raison:
				"un même groupe (domaine racine partagé par plusieurs orgs, ou org:<id>) n'entre qu'une fois : une ligne gardée par groupe, la première par empreinte(seed, groupe)",
		},
		equilibrage: {
			disponibles: equilibrage.disponibles,
			retenues: equilibrage.retenues,
			part_na_visee: equilibrage.partNAVisee,
			part_na_atteinte: equilibrage.partNA,
		},
		splits: parSplit,
		anti_fuite: antiFuite,
		requetes_source: [
			{
				nom: "candidats_org",
				description:
					"org (id, slug, name, dept, sector, effectif_min, domain, website) : NA si isNaDepartment(dept) et (domain ou effectif_min non nul), sinon dept non nul hors-NA",
			},
			{
				nom: "features_aggregees",
				description:
					"une requête ANY($1) sur les org_id retenus : dns_domaine (org_ids), ct_sous_domaine/ct_certificat_suspect/indicator par racine (= ou LIKE '%.'||racine), fuite_org/ransomware_victim/org_risk_score par org_id",
			},
		],
		date: jourISO(),
		fichiers: {
			"cti-equilibre.ndjson": {
				lignes: ecriture.lignes,
				octets: ecriture.octets,
				sha256: ecriture.sha256,
			},
		},
	};
	ecrireManifeste(join(outDir, "cti-equilibre.manifeste.json"), manifeste);

	console.log(
		`export: ${ecriture.lignes} lignes (${equilibrage.retenues.NA} NA, ${equilibrage.retenues.HORS_NA} hors-NA), part NA ${equilibrage.partNA.toFixed(4)}, sha256 ${ecriture.sha256}`,
	);
}

try {
	await principal();
} catch (erreur) {
	console.error(erreur);
	process.exitCode = 1;
} finally {
	await closePools();
}
