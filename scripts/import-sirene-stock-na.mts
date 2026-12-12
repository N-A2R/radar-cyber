/**
 * Import massif du référentiel entreprises de Nouvelle-Aquitaine depuis le
 * stock SIRENE national (data.gouv.fr, édition mensuelle).
 *
 * La vague qui rend « toutes les entreprises » littéral : l'API paginée
 * (25/page) ne pouvait jamais couvrir les 88 divisions NAF — le stock complet
 * les couvre en un passage. Trois fichiers, trois passages en streaming, sans
 * extraction sur disque :
 *
 *   1. `StockEtablissement` — sièges actifs des 12 départements NA, diffusibles :
 *      siret → commune, NAF établissement, tranche d'effectifs, enseignes.
 *   2. `StockUniteLegale` — pour ces sirens : dénomination, dénominations
 *      usuelles, nature juridique, tranche d'effectifs unité légale.
 *   3. `GéolocalisationEtablissement` — pour ces sirets : latitude/longitude
 *      WGS84 (variables `y_latitude` / `x_longitude`, déjà en degrés). Ce
 *      passage est facultatif : sans `--geoloc`, les organisations sont
 *      insérées avec lat/lon NULL, que l'enrichissement géographique
 *      (`enrichir-referentiel.mts --champ=geo`) complète ensuite par code
 *      postal/commune.
 *
 * Filtres assumés :
 *   - `etablissementSiege = true` : une unité légale = une ligne ; les sites
 *     secondaires viendront en vague 2 si la carte en a besoin ;
 *   - `statutDiffusionEtablissement = O` : les entités à diffusion restreinte
 *     sont des personnes — le radar suit des organisations ;
 *   - catégorie juridique 7xxx (collectivités, établissements publics)
 *     écartée : déjà au référentiel par l'annuaire administratif et
 *     `referentiel-na` ; les associations (92xx) sont gardées avec leur kind ;
 *   - sièges **actifs** seulement : le stock porte tout l'historique depuis
 *     1960, et les sièges fermés sont pour l'essentiel des entreprises
 *     disparues avant la fenêtre. Angle mort assumé : une entreprise fermée
 *     en cours de fenêtre après incident reviendra avec le fichier
 *     Historique.
 *
 * Écriture : INSERT par paquets de 500 avec `ON CONFLICT (siren) DO NOTHING` —
 * idempotent, rejouable, pas de transaction géante sur 400k lignes. Les
 * organisations déjà présentes (imports API du 13-14 novembre) sont gardées
 * telles quelles. Un seul fait `referentiel.charged` au journal, hors
 * transaction : une lacune de journal ne doit pas annuler un import.
 *
 * Usage :
 *   DATABASE_URL=... tsx scripts/import-sirene-stock-na.mts \
 *     --etab=stock-etablissement.zip --ul=stock-unitelegale.zip \
 *     [--geoloc=geoloc.zip] [--dry-run]
 */
import { spawn } from "node:child_process";
import { closePools, query, ingestQuery } from "../apps/api/src/db.js";
import { consignerLot } from "../apps/api/src/journal/index.js";
import { secteurDeDivision } from "./naf-division-secteurs.mts";
import { secteurDeNaf } from "./naf-secteurs.mts";
import { DEPTS_NA, TRANCHE_EFFECTIF_MIN, decouper, dedouillerParSiren, lireCsv, slugifier } from "./sirene-commun.mts";
import { ecrireOrgsSirene } from "./sirene-ecriture.mts";

const args = process.argv.slice(2);
const opt = (nom: string): string | null =>
	args.find((a) => a.startsWith(`--${nom}=`))?.split("=").slice(1).join("=") ?? null;
const DRY_RUN = args.includes("--dry-run");

const ETAB_ZIP = opt("etab");
const UL_ZIP = opt("ul");
const GEOLOC_ZIP = opt("geoloc");
if (!ETAB_ZIP || !UL_ZIP) {
	console.error("usage: --etab=<zip> --ul=<zip> [--geoloc=<zip>] [--dry-run]");
	process.exit(1);
}

type Siege = {
	siren: string;
	siret: string;
	codeCommune: string;
	libelleCommune: string;
	naf: string | null;
	trancheEtab: string | null;
	enseignes: string[];
};

async function main(): Promise<void> {
	// Passage 1 — établissements : sièges NA diffusibles.
	console.log("Passage 1/3 — StockEtablissement (sièges NA, diffusion O)...");
	const sieges = new Map<string, Siege>();
	let fermes = 0;
	await lireCsv(ETAB_ZIP,
		["siren", "siret", "etablissementsiege", "etatadministratifetablissement", "statutdiffusionetablissement",
			"codecommuneetablissement", "libellecommuneetablissement", "activiteprincipaleetablissement",
			"trancheeffectifsetablissement", "enseigne1etablissement"],
		(e) => {
			// v3 du stock : booleans « true/false », états « A »/« F ».
			const siege = e.etablissementsiege.toLowerCase();
			if (siege !== "true" && siege !== "oui") return;
			if (e.statutdiffusionetablissement.toUpperCase() !== "O") return;
			const codeCommune = e.codecommuneetablissement;
			const dept = codeCommune.slice(0, 2);
			if (!DEPTS_NA.has(dept)) return;
			// Sièges actifs seulement : les sièges fermés (historique complet du
			// stock depuis 1960) multiplieraient le référentiel par cinq pour
			// servir surtout des entreprises disparues avant la fenêtre.
			if (e.etatadministratifetablissement.toUpperCase() !== "A") { fermes++; return; }
			sieges.set(e.siret, {
				siren: e.siren,
				siret: e.siret,
				codeCommune,
				libelleCommune: e.libellecommuneetablissement || "",
				naf: e.activiteprincipaleetablissement || null,
				trancheEtab: e.trancheeffectifsetablissement || null,
				enseignes: e.enseigne1etablissement ? [e.enseigne1etablissement] : [],
			});
		});
	console.log(`  sièges NA actifs retenus : ${sieges.size.toLocaleString("fr-FR")} (fermés écartés : ${fermes.toLocaleString("fr-FR")})`);
	// Index SIREN : le passage 2 lit des unités légales, pas des sirets.
	const sirensNa = new Set<string>();
	for (const s of sieges.values()) sirensNa.add(s.siren);

	// Passage 2 — unités légales : dénominations, nature, effectifs.
	console.log("Passage 2/3 — StockUniteLegale (dénominations, natures, effectifs)...");
	const unites = new Map<string, {
		nom: string; usuelles: string[]; categorie: string; tranche: string | null; etat: string;
	}>();
	let collectivites = 0;
	let particuliers = 0;
	await lireCsv(UL_ZIP,
		["siren", "denominationunitelegale", "denominationusuelle1unitelegale", "denominationusuelle2unitelegale",
			"denominationusuelle3unitelegale", "categoriejuridiqueunitelegale", "trancheeffectifsunitelegale",
			"etatadministratifunitelegale"],
		(e) => {
			if (!sirensNa.has(e.siren)) return;
			const categorie = e.categoriejuridiqueunitelegale;
			if (categorie.startsWith("7")) { collectivites++; return; }
			const usuelles = [e.denominationusuelle1unitelegale, e.denominationusuelle2unitelegale, e.denominationusuelle3unitelegale]
				.filter((u) => u.length > 0);
			unites.set(e.siren, {
				nom: e.denominationunitelegale || usuelles[0] || "",
				usuelles,
				categorie,
				tranche: e.trancheeffectifsunitelegale || null,
				etat: e.etatadministratifunitelegale,
			});
		});
	console.log(`  unités légales retenues : ${unites.size.toLocaleString("fr-FR")} (collectivités publiques écartées : ${collectivites.toLocaleString("fr-FR")}, particuliers : ${particuliers.toLocaleString("fr-FR")})`);

	// Passage 3 — géolocalisation des sièges retenus (facultatif).
	const coordonnees = new Map<string, { lat: string; lon: string }>();
	if (GEOLOC_ZIP) {
		console.log("Passage 3/3 — GéolocalisationEtablissement (lat/lon des sièges)...");
		await lireCsv(GEOLOC_ZIP,
			["siret", "y_latitude", "x_longitude"],
			(e) => {
				if (!sieges.has(e.siret)) return;
				if (e.y_latitude && e.x_longitude) {
					coordonnees.set(e.siret, { lat: e.y_latitude, lon: e.x_longitude });
				}
			});
		console.log(`  sièges géolocalisés : ${coordonnees.size.toLocaleString("fr-FR")} / ${sieges.size.toLocaleString("fr-FR")}`);
	} else {
		console.log("Passage 3/3 ignoré (--geoloc absent) : lat/lon laissés NULL, à compléter par l'enrichissement géo.");
	}

	// Fusion + insertion par paquets.
	type LigneOrg = {
		siren: string; nom: string; slug: string; kind: string; sector: string | null;
		naf: string | null; dept: string; city: string | null; lat: string | null; lon: string | null;
		effectifMin: number | null; aliases: string[];
	};
	const lignesBrutes: LigneOrg[] = [];
	for (const [siret, siege] of sieges) {
		const unite = unites.get(siege.siren);
		if (!unite || unite.nom.length === 0) continue;
		const secteur =
			secteurDeNaf(siege.naf) ?? secteurDeDivision(siege.naf);
		const geo = coordonnees.get(siret);
		const aliases = [...new Set([...unite.usuelles, ...siege.enseignes])]
			.filter((a) => a.length > 0 && a !== unite.nom)
			.slice(0, 6);
		lignesBrutes.push({
			siren: siege.siren,
			nom: unite.nom.slice(0, 200),
			slug: slugifier(unite.nom, siege.siren),
			kind: unite.categorie.startsWith("92") ? "association" : "entreprise",
			sector: secteur,
			naf: siege.naf,
			dept: siege.codeCommune.slice(0, 2),
			city: siege.libelleCommune || null,
			lat: geo?.lat ?? null,
			lon: geo?.lon ?? null,
			effectifMin: TRANCHE_EFFECTIF_MIN[siege.trancheEtab ?? ""] ?? TRANCHE_EFFECTIF_MIN[unite.tranche ?? ""] ?? null,
			aliases,
		});
	}
	// Un même siren peut apparaître plusieurs fois (siret répété, siège
	// secondaire) : un seul INSERT par siren, sinon le conflit d'index
	// unique fausse les compteurs et le paquet.
	const { uniques: lignes, doublons: sirensDedoublonnes } = dedouillerParSiren(lignesBrutes, (l) => l.siren);
	console.log(`\nOrganisations à insérer : ${lignes.length.toLocaleString("fr-FR")} (doublons SIREN écartés : ${sirensDedoublonnes.toLocaleString("fr-FR")})`);

	if (DRY_RUN) {
		const parSecteur: Record<string, number> = {};
		for (const l of lignes) parSecteur[l.sector ?? "(null)"] = (parSecteur[l.sector ?? "(null)"] ?? 0) + 1;
		console.log("dry-run — par secteur :", parSecteur);
		await closePools();
		return;
	}

	const PAQUET = 500;
	const bilan = await ecrireOrgsSirene(
		lignes.map((l) => ({
			siren: l.siren, nom: l.nom, slug: l.slug, kind: l.kind, sector: l.sector,
			naf: l.naf, dept: l.dept, city: l.city, lat: l.lat, lon: l.lon,
			effectifMin: l.effectifMin, entitySource: "sirene",
		})),
		PAQUET,
	);
	const inserees = bilan.inserees;
	const existantes = bilan.existantes;
	console.log(`Organisations insérées : ${inserees.toLocaleString("fr-FR")} — déjà présentes : ${existantes.toLocaleString("fr-FR")}`);

	// Aliases des nouvelles organisations : dénominations usuelles et enseignes.
	const aliasNouvelles = lignes.filter((l) => l.aliases.length > 0);
	let aliasInserts = 0;
	for (let d = 0; d < aliasNouvelles.length; d += PAQUET) {
		const paquet = aliasNouvelles.slice(d, d + PAQUET);
		const valeurs: unknown[] = [];
		const tuples: string[] = [];
		let b = 0;
		for (const l of paquet) {
			for (const alias of l.aliases) {
				valeurs.push(l.slug, alias, "sirene");
				tuples.push(`($${b + 1},$${b + 2},$${b + 3})`);
				b += 3;
			}
		}
		const r = await ingestQuery(
			`INSERT INTO org_alias (org_id, alias, source)
			 SELECT o.id, x.alias, x.source FROM org o
			 JOIN (VALUES ${tuples.join(",")}) AS x(slug, alias, source) ON o.slug = x.slug
			 LEFT JOIN org_alias oa ON oa.org_id = o.id AND oa.alias = x.alias
			 WHERE oa.id IS NULL`,
			valeurs,
		);
		aliasInserts += r.rowCount ?? 0;
	}
	console.log(`Aliases ajoutés : ${aliasInserts.toLocaleString("fr-FR")}`);

	// Un fait de chargement pour la vague, hors transaction.
	const { rows } = await query<{ n: string }>("SELECT count(*)::text AS n FROM org");
	const fait = {
		kind: "referentiel.charged" as const,
		subject: "sirene-stock-na",
		summary: `stock SIRENE NA : ${inserees.toLocaleString("fr-FR")} insérées, ${existantes.toLocaleString("fr-FR")} déjà présentes, total ${rows[0]?.n}`,
		actor: "moteur:sirene-stock@1",
		payload: {
			inserees, existantes, totalEnBase: Number(rows[0]?.n ?? 0),
			siegesVus: sieges.size, collectivitesEcarter: collectivites, particuliersEcartes: particuliers,
			geolocalisees: coordonnees.size, aliases: aliasInserts,
		},
	};
	const lot = await consignerLot([fait]);
	console.log(`journal : ${lot.consignes} fait(s) consigné(s), ${lot.lacunes} lacune(s), ${lot.erreurs.length} échec(s)`);

	await closePools();
}

await main().catch(async (e) => {
	console.error(e);
	await closePools().catch(() => {});
	process.exit(1);
});
