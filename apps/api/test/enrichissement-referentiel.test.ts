import test, { after } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
	analyserOrganisation,
	calculerCouverture,
	CHAMPS,
	choisirCandidat,
	codePostalValide,
	couvertureVide,
	entreprisesDepuisApi,
	hotePublic,
	indexerCommunes,
	indexerEntreprises,
	lireJson,
	nafVersSecteur,
	nomNormalise,
	normaliserNaf,
	proposerDomaine,
	proposerGeo,
	racineAdmissible,
	verifierDomaine,
	type Commune,
	type ContexteEnrichissement,
	type EntrepriseSnapshot,
	type FetchLike,
	type OrgEnrichissable,
	type Proposition,
	type TentativeDomaine,
	type ReponseLike,
} from "../src/referentiel/enrichissement.js";
import {
	appliquerLot,
	lireOrganisations,
	mesurerCouverture,
} from "../src/referentiel/enrichissement-db.js";
import { query } from "../src/db.js";
import { sirenUnique } from "./helpers/siren.js";

const SIREN_VIDE = sirenUnique("enrichissement-referentiel:vide");
const SIREN_PLEIN = sirenUnique("enrichissement-referentiel:plein");

function org(sur: Partial<OrgEnrichissable> = {}): OrgEnrichissable {
	return {
		id: 1,
		name: "Test Organisation",
		name_norm: "test organisation",
		domain: null,
		website: null,
		siren: null,
		naf: null,
		sector: null,
		city: "Bordeaux",
		dept: "33",
		lat: null,
		lon: null,
		...sur,
	};
}

function commune(sur: Partial<Commune> = {}): Commune {
	return {
		code: "33063",
		nom: "Bordeaux",
		departement: "33",
		codesPostaux: ["33000"],
		lat: 44.8378,
		lon: -0.5792,
		population: 260_000,
		...sur,
	};
}

function entreprise(sur: Partial<EntrepriseSnapshot> = {}): EntrepriseSnapshot {
	return {
		siren: "123456789",
		nom: "TEST ORGANISATION",
		naf: "62.02A",
		etat: "actif",
		siege: { codePostal: "33000", commune: "Bordeaux", departement: "33" },
		...sur,
	};
}

function contexte(sur: Partial<ContexteEnrichissement> = {}): ContexteEnrichissement {
	return {
		champs: new Set(CHAMPS),
		seuil: 0.7,
		modeSiren: "snapshot",
		verifierHttp: false,
		apiBase: "https://api.invalid/search",
		timeoutMs: 1000,
		retries: 0,
		entreprisesParNom: new Map(),
		entreprisesParSiren: new Map(),
		communesParCp: new Map(),
		communesParNom: new Map(),
		...sur,
	};
}

function reponse(statut: number, url: string, corps: unknown = {}, entetes: Record<string, string> = {}): ReponseLike {
	return {
		status: statut,
		url,
		headers: { get: (nom) => entetes[nom.toLowerCase()] ?? null },
		json: async () => corps,
		body: { cancel: async () => {} },
	};
}

/* ---------------------------- normalisation ------------------------------ */

test("normalisations et vocabulaire NAF", () => {
	assert.equal(nomNormalise("Établissement de l'Hôpital—Saint-André"), "etablissement de l hopital saint andre");
	assert.equal(codePostalValide(" 33 000 "), null);
	assert.equal(codePostalValide("33000"), "33000");
	assert.equal(normaliserNaf("6202A"), "62.02A");
	assert.equal(normaliserNaf("62.02A"), "62.02A");
	assert.equal(normaliserNaf("nonsense"), null);
	assert.deepEqual(nafVersSecteur("62.02A"), { secteur: "numerique", libelle: "Numérique et télécommunications" });
	assert.equal(nafVersSecteur("86.10Z")?.secteur, "sante");
	assert.equal(nafVersSecteur(null), null);
});

test("racine de domaine : fournisseur, TLD et hôte privé refusés", () => {
	assert.equal(racineAdmissible("www.exemple.fr"), true);
	assert.equal(racineAdmissible("gmail.com"), false);
	assert.equal(racineAdmissible("serveur.invalid"), false);
	assert.equal(racineAdmissible("192.168.1.4"), false);
});

/* ------------------------------- domaine -------------------------------- */

test("HTTP 200 sur le même domaine : confiance et source tracées", async () => {
	const ctx = contexte({
		verifierHttp: true,
		fetchHttp: (async () => reponse(200, "https://www.exemple.fr/accueil")) as FetchLike,
	});
	const verification = await verifierDomaine("exemple.fr", ctx);
	assert.deepEqual(verification, {
		ok: true,
		statut: 200,
		urlFinale: "https://www.exemple.fr/accueil",
		hoteFinal: "www.exemple.fr",
	});
	const tentatives: TentativeDomaine[] = [];
	const proposition = await proposerDomaine(org({ name: "EXEMPLE FR", domain: "exemple.fr" }), ctx, tentatives);
	assert.ok(proposition);
	assert.equal(proposition!.champ, "domain");
	assert.equal(proposition!.source, "http-200:www.exemple.fr");
	assert.ok(proposition!.confiance >= 0.8);
	assert.equal(tentatives[0]!.ok, true);
});

test("HTTP : 404, redirection hors domaine, timeout et hors ligne", async () => {
	const base = contexte({ verifierHttp: true });
	assert.equal((await verifierDomaine("exemple.fr", { ...base, fetchHttp: (async () => reponse(404, "https://exemple.fr")) as FetchLike })).ok, false);
	assert.equal(
		(await verifierDomaine("exemple.fr", { ...base, fetchHttp: (async () => reponse(200, "https://ailleurs.com/")) as FetchLike })).ok,
		false,
	);
	assert.match(
		JSON.stringify(await verifierDomaine("exemple.fr", {
			...base,
			fetchHttp: (async () => { throw new Error("timeout"); }) as FetchLike,
		})),
		/timeout/,
	);
	assert.equal((await verifierDomaine("exemple.fr", contexte())).ok, false);
	const tentatives: TentativeDomaine[] = [];
	assert.equal(await proposerDomaine(org({ website: "exemple.fr" }), contexte(), tentatives), null);
	assert.equal(tentatives[0]!.motif, "verification-desactivee");
});

/* -------------------------------- SIREN --------------------------------- */

test("API recherche-entreprises : parsing tolérant et score de correspondance", () => {
	const candidats = entreprisesDepuisApi({
		results: [{
			siren: "123456789",
			nom_complet: "TEST ORGANISATION",
			nom_raison_sociale: "TEST ORGANISATION SA",
			etat_administratif: "A",
			siege: { activite_principale: "6202A", code_postal: "33000", libelle_commune: "Bordeaux", departement: "33" },
		}],
		total_results: 1,
	});
	assert.equal(candidats.length, 2); // nom complet + raison sociale (alias)
	assert.equal(candidats[0]!.origine, "api");
	assert.equal(candidats[1]!.alias, true);
	const choix = choisirCandidat(org(), candidats);
	assert.equal(choix.ok, true);
	if (choix.ok) {
		assert.ok(choix.evaluation.confiance >= 0.9);
		assert.ok(choix.evaluation.raisons.includes("departement"));
	}
});

test("deux SIREN pour le même nom : refus ambigu, jamais de choix arbitraire", () => {
	const choix = choisirCandidat(org(), [
		{ ...entreprise({ siren: "111111111" }), origine: "snapshot", alias: false },
		{ ...entreprise({ siren: "222222222" }), origine: "snapshot", alias: false },
	]);
	assert.deepEqual(choix, { ok: false, motif: "match-ambigu" });
	assert.deepEqual(choisirCandidat(org({ name: "Autre" }), []), { ok: false, motif: "sans-match" });
});

test("retry JSON sur 429 puis réussite, et JSON invalide", async () => {
	let appels = 0;
	const fetch: FetchLike = (async () => {
		appels++;
		return appels === 1 ? reponse(429, "https://api.invalid/") : reponse(200, "https://api.invalid/", { results: [] });
	}) as FetchLike;
	const attentes: number[] = [];
	const resultat = await lireJson(fetch, "https://api.invalid/", 2, async (ms) => { attentes.push(ms); });
	assert.equal(resultat.ok, true);
	assert.equal(appels, 2);
	assert.deepEqual(attentes, [200]); // backoff par défaut sans en-tête
	const avecRetryAfter: FetchLike = (async () =>
		attentes.length === 1
			? reponse(429, "https://api.invalid/", {}, { "retry-after": "2" })
			: reponse(200, "https://api.invalid/", { results: [] })) as FetchLike;
	await lireJson(avecRetryAfter, "https://api.invalid/", 1, async (ms) => { attentes.push(ms); });
	assert.equal(attentes.at(-1), 2000); // Retry-After: 2 s respecté
	const mauvais: FetchLike = (async () => ({
		status: 200, url: "https://api.invalid/", json: async () => { throw new Error("cassé"); },
	})) as FetchLike;
	const echec = await lireJson(mauvais, "https://api.invalid/", 0, async () => {});
	assert.equal(echec.ok, false);
	if (!echec.ok) assert.match(echec.motif, /json-invalide/);
});

/* ---------------------------------- géo --------------------------------- */

test("géo par code postal :unique, ambigu, nom de commune et cohérence dept", () => {
	const ctx = contexte({
		communesParCp: indexerCommunes([
			commune(),
			commune({ code: "33064", nom: "Mérignac", codesPostaux: ["33000"], population: 70_000, lat: 44.84, lon: -0.6 }),
			commune({ code: "16001", nom: "Abzac", codesPostaux: ["16500"], departement: "16" }),
			commune({ code: "99999", nom: "Nulle", codesPostaux: ["99999"], lat: null, lon: null }),
		]).parCp,
	});
	const index = ctx.communesParCp;
	const ctxComplet = contexte({
		communesParCp: index,
		communesParNom: indexerCommunes([commune(), commune({ code: "16001", nom: "Abzac", departement: "16" }) ]).parNom,
	});
	const unique = proposerGeo(org({ city: "16500 Abzac", dept: "16" }), ctxComplet, "16500");
	assert.equal(unique.ok, true);
	if (unique.ok) {
		assert.equal(unique.proposition.confiance, 0.95);
		assert.equal(unique.proposition.valeur.commune, "Abzac");
	}
	const ambigu = proposerGeo(org({ city: null, dept: "33" }), ctxComplet, "33000");
	assert.equal(ambigu.ok, true);
	if (ambigu.ok) {
		assert.equal(ambigu.proposition.confiance, 0.65);
		assert.equal(ambigu.proposition.valeur.commune, "Bordeaux");
	}
	assert.equal(proposerGeo(org({ dept: "33" }), ctxComplet, "99999").ok, false);
	assert.equal(proposerGeo(org({ dept: "33" }), ctxComplet, "16500").ok, false);
	assert.equal(proposerGeo(org({ city: "Abzac", dept: "16" }), ctxComplet).ok, true);
	assert.equal(proposerGeo(org({ city: null }), ctxComplet).ok, false);
});

/* --------------------------- orchestration ------------------------------- */

test("analyserOrganisation : SIREN, secteur et géo depuis les snapshots", async () => {
	const indexE = indexerEntreprises([entreprise()]);
	const indexC = indexerCommunes([commune()]);
	const ctx = contexte({
		entreprisesParNom: indexE.parNom,
		entreprisesParSiren: indexE.parSiren,
		communesParCp: indexC.parCp,
		communesParNom: indexC.parNom,
	});
	const resultat = await analyserOrganisation(org({ name: "TEST ORGANISATION" }), ctx);
	const champs = resultat.propositions.map((p) => p.champ).sort();
	assert.deepEqual(champs, ["geo", "secteur", "siren"]);
	assert.equal(resultat.propositions.find((p) => p.champ === "siren")?.source, "sirene-snapshot");
	assert.equal(resultat.propositions.find((p) => p.champ === "secteur")?.valeur.secteur, "numerique");
	assert.equal(resultat.propositions.find((p) => p.champ === "geo")?.source, "codes-postaux-communes");
	assert.ok(resultat.rejets.some((r) => r.champ === "domain" && r.motif === "sans-candidat"));
	assert.equal(resultat.tentativesHttp, 0);
	assert.equal(resultat.appelsApi, 0);
});

test("états vides : aucune donnée, aucun réseau, aucune proposition", async () => {
	const resultat = await analyserOrganisation(org({ city: null, name: "Sans fiche" }), contexte());
	assert.equal(resultat.propositions.length, 0);
	assert.deepEqual(resultat.rejets.map((r) => r.motif).sort(), [
		"sans-candidat", "sans-code-postal", "sans-match", "sans-match",
	]);
});

test("couverture projetée : gains par champ et division par zéro", () => {
	const avant = couvertureVide();
	avant.domain.remplis = 10;
	avant.siren.remplis = 50;
	avant.secteur.remplis = 60;
	avant.geo.remplis = 20;
	const propositions: Proposition[] = [
		{ orgId: 1, champ: "domain", valeur: { domaine: "a.fr" }, source: "http-200:a.fr", confiance: 0.9, details: {} },
		{ orgId: 1, champ: "geo", valeur: { lat: 45, lon: 0 }, source: "codes-postaux-communes", confiance: 0.8, details: {} },
	];
	const apres = calculerCouverture(100, avant, propositions);
	assert.equal(apres.domain.remplis, 11);
	assert.equal(apres.domain.taux, 0.11);
	assert.equal(apres.geo.gain, 1);
	assert.equal(apres.siren.taux, 0.5);
	assert.equal(calculerCouverture(0, avant, []).domain.taux, 0);
});

/* ----------------------------- intégration ------------------------------- */

test("base : lecture paginée, application idempotente, provenance et non-écrasement", async () => {
	const { rows: inseres } = await query<{ id: number; slug: string }>(
		`INSERT INTO org (name, slug, kind, city, dept, status)
		 VALUES ('Orgo Sans Valeur', 'test-enrichissement-vide', 'entreprise', 'Bordeaux', '33', 'confirme'),
		        ('Orgo Deja Renseignee', 'test-enrichissement-plein', 'entreprise', 'Bordeaux', '33', 'confirme')
		 ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name
		 RETURNING id, slug`,
	);
	const vide = inseres.find((r) => r.slug === "test-enrichissement-vide")!;
	const plein = inseres.find((r) => r.slug === "test-enrichissement-plein")!;
	await query(
		`UPDATE org SET domain = 'deja.fr', siren = '${SIREN_PLEIN}', sector = 'sante', lat = 48.8, lon = 2.3
		  WHERE id = $1`,
		[plein.id],
	);
	await query("UPDATE org SET effectif_min = 120 WHERE id = $1", [vide.id]);
	const apresId = Math.max(plein.id, vide.id) - 2;
	const lus = await lireOrganisations({ champs: new Set(CHAMPS), apresId, limite: 100 });
	assert.ok(lus.some((o) => o.id === vide.id));
	assert.ok(!lus.some((o) => o.id === plein.id));

	// Le seuil d'effectif est un filtre SQL strict : 120 >= 50 oui, 120 >= 500 non.
	const auSeuil = await lireOrganisations({ champs: new Set(CHAMPS), apresId, limite: 100, effectifMin: 50 });
	assert.ok(auSeuil.some((o) => o.id === vide.id));
	const auDessus = await lireOrganisations({ champs: new Set(CHAMPS), apresId, limite: 100, effectifMin: 500 });
	assert.ok(!auDessus.some((o) => o.id === vide.id));

	const propositions: Proposition[] = [
		{ orgId: vide.id, champ: "domain", valeur: { domaine: "nouveau.fr" }, source: "http-200:nouveau.fr", confiance: 0.88, details: { codeHttp: 200 } },
		{ orgId: vide.id, champ: "siren", valeur: { siren: SIREN_VIDE }, source: "recherche-entreprises-api", confiance: 0.93, details: {} },
		{ orgId: vide.id, champ: "secteur", valeur: { secteur: "numerique", naf: "62.02A", libelle: "Numérique" }, source: "recherche-entreprises-api", confiance: 0.91, details: {} },
		{ orgId: vide.id, champ: "geo", valeur: { lat: 44.8378, lon: -0.5792, codePostal: "33000", commune: "Bordeaux", codeCommune: "33063" }, source: "codes-postaux-communes", confiance: 0.95, details: {} },
		{ orgId: plein.id, champ: "domain", valeur: { domaine: "écrasement.fr" }, source: "http-200:ecrasement.fr", confiance: 0.99, details: {} },
	];
	const avant = await mesurerCouverture();
	const premiere = await appliquerLot(propositions);
	assert.equal(premiere.valeursTracees, 5);
	assert.equal(premiere.colonnesMisesAJour, 4);

	const { rows } = await query<{
		domain: string | null; siren: string | null; sector: string | null;
		lat: number | null; geo_source: string | null; naf: string | null;
	}>("SELECT domain, siren, sector, lat, lon, geo_source, naf FROM org WHERE id = ANY($1::int[])", [[vide.id, plein.id]]);
	const orgVide = rows.find((r) => r.domain === "nouveau.fr")!;
	const orgPlein = rows.find((r) => r.domain === "deja.fr")!;
	assert.equal(orgVide.siren, SIREN_VIDE);
	assert.equal(orgVide.sector, "numerique");
	assert.equal(orgVide.naf, "62.02A");
	assert.equal(orgVide.lat, 44.8378);
	assert.match(orgVide.geo_source!, /^code-postal:/);
	assert.equal(orgPlein.siren, SIREN_PLEIN);
	assert.equal(orgPlein.sector, "sante");
	assert.equal(orgPlein.lat, 48.8);

	const traces = await query<{ champ: string; source: string; confiance: string }>(
		"SELECT champ, source, confiance::text FROM org_enrichissement WHERE org_id = $1 ORDER BY champ",
		[vide.id],
	);
	assert.deepEqual(traces.rows.map((t) => t.champ).sort(), ["code_postal", "domaine", "geo", "secteur", "siren"]);
	assert.equal(traces.rows.find((t) => t.champ === "domaine")?.source, "http-200:nouveau.fr");
	assert.equal(traces.rows.find((t) => t.champ === "domaine")?.confiance, "0.88");

	const seconde = await appliquerLot(propositions);
	assert.equal(seconde.colonnesMisesAJour, 0);
	// Idempotence stricte : rejouer ne réécrit ni provenance ni horodatage.
	assert.equal(seconde.valeursTracees, 0);
	assert.equal(seconde.lignesRejetees, 0);
	const apres = await mesurerCouverture();
	assert.ok(apres.avant.domain.remplis > avant.avant.domain.remplis);
	assert.equal(apres.avant.geo.traces, 1);
	assert.equal(apres.avant.siren.traces, 1);

	// Une seule table de provenance : la valeur est écrite directement dans 049,
	// au format texte historique lu par les consommateurs.
	const { rows: miroir } = await query<{ champ: string; valeur: string; source: string; verifie_at: string }>(
		"SELECT champ, valeur, source, verifie_at::text FROM org_enrichissement WHERE org_id = $1 ORDER BY champ",
		[vide.id],
	);
	const parChamp = new Map(miroir.map((m) => [m.champ, m]));
	assert.equal(parChamp.get("domaine")?.valeur, "nouveau.fr");
	assert.equal(parChamp.get("domaine")?.source, "http-200:nouveau.fr");
	assert.equal(parChamp.get("siren")?.valeur, SIREN_VIDE);
	assert.equal(parChamp.get("geo")?.valeur, "44.8378,-0.5792");
	assert.equal(parChamp.get("code_postal")?.valeur, "33000");
	// Rejeu : la garde stricte laisse la ligne historique intacte.
	const horodatage = parChamp.get("domaine")?.verifie_at;
	const { rows: miroirApres } = await query<{ verifie_at: string }>(
		"SELECT verifie_at::text FROM org_enrichissement WHERE org_id = $1 AND champ = 'domaine'",
		[vide.id],
	);
	assert.equal(miroirApres[0]?.verifie_at, horodatage);
});

test("bitemporal : lecture, couverture et application ignorent les versions closes de org", async () => {
	const couvertureAvant = await mesurerCouverture();
	const { rows } = await query<{ id: number }>(
		`INSERT INTO org (name, slug, kind, city, dept, status, valid_from, valid_to, superseded_at)
		 VALUES ('Orgo Supersedee', 'test-enrichissement-supersedee', 'entreprise', 'Bordeaux', '33',
		         'confirme', now() - interval '2 days', now() - interval '1 day', now() - interval '1 day')
		 RETURNING id`,
	);
	const id = rows[0]!.id;

	// La version close est en défaut sur tous les champs mais ne doit pas être
	// restituée comme organisation à enrichir, ni comptée dans la couverture.
	const lus = await lireOrganisations({ champs: new Set(CHAMPS), apresId: id - 1, limite: 100 });
	assert.equal(lus.some((o) => o.id === id), false, "version close lue par lireOrganisations");
	const couvertureApres = await mesurerCouverture();
	assert.equal(couvertureApres.total - couvertureAvant.total, 0, "version close comptée dans la couverture");

	// Une proposition explicite sur une version close ne doit ni tracer de
	// provenance ni écrire la colonne historique.
	const applique = await appliquerLot([
		{ orgId: id, champ: "domain", valeur: { domaine: "clos.fr" }, source: "test", confiance: 0.95, details: {} },
	]);
	assert.equal(applique.valeursTracees, 0, "provenance tracée sur une version close");
	assert.equal(applique.colonnesMisesAJour, 0, "colonne mise à jour sur une version close");
	const { rows: etat } = await query<{ domain: string | null }>("SELECT domain FROM org WHERE id = $1", [id]);
	assert.equal(etat[0]!.domain, null);
	const { rows: traces } = await query<{ n: number }>(
		"SELECT count(*)::int AS n FROM org_enrichissement WHERE org_id = $1", [id],
	);
	assert.equal(traces[0]!.n, 0);
});

test("garde-fous d'écriture : géo partielle préservée, provenance prime sur la colonne, valeur incomplète rejetée", async () => {
	const { rows } = await query<{ id: number }>(
		`INSERT INTO org (name, slug, kind, city, dept, status)
		 VALUES ('Orgo Garde-Fous', 'test-enrichissement-gardes', 'entreprise', 'Bordeaux', '33', 'confirme')
		 ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name
		 RETURNING id`,
	);
	const id = rows[0]!.id;

	// 1) lat renseignée, lon vide : la latitude existante ne doit pas être écrasée.
	await query("UPDATE org SET lat = 48.8, lon = NULL, geo_source = NULL WHERE id = $1", [id]);
	const geo = await appliquerLot([
		{ orgId: id, champ: "geo", valeur: { lat: 44.8378, lon: -0.5792, commune: "Bordeaux" }, source: "codes-postaux-communes", confiance: 0.9, details: {} },
	]);
	assert.equal(geo.colonnesMisesAJour, 1);
	const { rows: g } = await query<{ lat: number; lon: number }>("SELECT lat, lon FROM org WHERE id = $1", [id]);
	assert.equal(Number(g[0]!.lat), 48.8);
	assert.equal(Number(g[0]!.lon), -0.5792);

	// 2) Provenance déjà forte (0.9), colonne vide, proposition faible (0.3) :
	//    la colonne ne doit PAS être remplie avec une valeur non tracée.
	await query("UPDATE org SET domain = NULL WHERE id = $1", [id]);
	await query(
		`INSERT INTO org_enrichissement (org_id, champ, valeur, source, confiance, preuve)
		 VALUES ($1, 'domaine', 'fort.fr', 'manuel', 0.9, '{}'::jsonb)
		 ON CONFLICT (org_id, champ) DO UPDATE
		   SET valeur = EXCLUDED.valeur, source = EXCLUDED.source, confiance = EXCLUDED.confiance`,
		[id],
	);
	const faible = await appliquerLot([
		{ orgId: id, champ: "domain", valeur: { domaine: "faible.fr" }, source: "http-200:faible.fr", confiance: 0.3, details: {} },
	]);
	assert.equal(faible.valeursTracees, 0);
	assert.equal(faible.colonnesMisesAJour, 0);
	const { rows: d } = await query<{ domain: string | null }>("SELECT domain FROM org WHERE id = $1", [id]);
	assert.equal(d[0]!.domain, null);
	const { rows: p } = await query<{ source: string; confiance: string }>(
		"SELECT source, confiance::text FROM org_enrichissement WHERE org_id = $1 AND champ = 'domaine'",
		[id],
	);
	assert.equal(p[0]!.source, "manuel");
	assert.equal(p[0]!.confiance, "0.9");

	// 3) Valeur sans la clé attendue : rejetée, aucune provenance NULL.
	const incomplet = await appliquerLot([
		{ orgId: id, champ: "siren", valeur: {}, source: "test", confiance: 0.5, details: {} },
	]);
	assert.equal(incomplet.valeursTracees, 0);
	assert.equal(incomplet.lignesRejetees, 1);
	const { rows: s } = await query<{ siren: string | null }>("SELECT siren FROM org WHERE id = $1", [id]);
	assert.equal(s[0]!.siren, null);
});

test("migration 055 : les lignes 054 sont fusionnées dans 049 puis la table est supprimée", async () => {
	const { rows } = await query<{ id: number }>(
		`INSERT INTO org (name, slug, kind, city, dept, status)
		 VALUES ('Orgo Migration 055', 'test-enrichissement-migration', 'entreprise', 'Bordeaux', '33', 'confirme')
		 ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name
		 RETURNING id`,
	);
	const id = rows[0]!.id;

	// Table 054 recréée telle qu'avant fusion, avec deux lignes à fusionner.
	await query(
		`CREATE TABLE IF NOT EXISTS org_enrichment (
		   org_id      integer NOT NULL REFERENCES org(id) ON DELETE CASCADE,
		   champ       text    NOT NULL CHECK (champ IN ('domain', 'siren', 'secteur', 'geo')),
		   valeur      jsonb   NOT NULL,
		   source      text    NOT NULL CHECK (length(btrim(source)) > 0),
		   confiance   numeric(4,3) NOT NULL CHECK (confiance >= 0 AND confiance <= 1),
		   details     jsonb   NOT NULL DEFAULT '{}'::jsonb,
		   verifie_le  timestamptz NOT NULL DEFAULT now(),
		   PRIMARY KEY (org_id, champ)
		 )`,
	);
	await query(
		`INSERT INTO org_enrichment (org_id, champ, valeur, source, confiance, details) VALUES
		   ($1, 'domain', '"ancien.fr"'::jsonb, 'http-200:ancien.fr', 0.700, '{"codeHttp":200}'::jsonb),
		   ($1, 'geo', '{"lat":1.5,"lon":2.5}'::jsonb, 'codes-postaux-communes', 0.600, '{}'::jsonb)`,
		[id],
	);
	// Conflit sur `domaine` : la garde stricte garde la meilleure confiance.
	await query(
		`INSERT INTO org_enrichissement (org_id, champ, valeur, source, confiance, preuve)
		 VALUES ($1, 'domaine', 'faible.fr', 'manuel', 0.500, '{}'::jsonb)`,
		[id],
	);

	const sql = await readFile(new URL("../../../db/migrate-055-fusion-provenance.sql", import.meta.url), "utf8");
	await query(sql);
	// Rejeu : la migration est idempotente.
	await query(sql);

	const { rows: present } = await query<{ ok: boolean }>(
		"SELECT to_regclass('public.org_enrichment') IS NOT NULL AS ok",
	);
	assert.equal(present[0]!.ok, false);
	const { rows: fusion } = await query<{ champ: string; valeur: string; source: string; confiance: string; statut: string | null }>(
		`SELECT champ, valeur, source, confiance::text, preuve->>'statut' AS statut
		   FROM org_enrichissement WHERE org_id = $1 ORDER BY champ`,
		[id],
	);
	assert.deepEqual(fusion.map((f) => f.champ), ["domaine", "geo"]);
	assert.equal(fusion[0]!.valeur, "ancien.fr");
	assert.equal(fusion[0]!.source, "http-200:ancien.fr");
	assert.equal(fusion[0]!.confiance, "0.7");
	assert.equal(fusion[0]!.statut, "200");
	assert.equal(fusion[1]!.valeur, "1.5,2.5");
});

test("hotePublic refuse les cibles IPv6 privées (SSRF), pas seulement l'IPv4", () => {
	for (const hote of ["[::1]", "fe80::1", "fd00::1", "[::ffff:127.0.0.1]", "127.0.0.1", "10.0.0.1"]) {
		assert.equal(hotePublic(hote), false, hote);
	}
	assert.equal(hotePublic("8.8.8.8"), true);
	assert.equal(hotePublic("exemple.fr"), true);
});

after(async () => {
	await query("DELETE FROM org_enrichissement WHERE org_id IN (SELECT id FROM org WHERE slug LIKE 'test-enrichissement-%')");
	await query("DELETE FROM org WHERE slug LIKE 'test-enrichissement-%'");
});
