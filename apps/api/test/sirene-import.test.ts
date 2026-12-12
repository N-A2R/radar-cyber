/**
 * Durcissement des imports SIRENE : découpage SCSV, tranches d'effectif,
 * retry HTTP borné et écriture idempotente/dédoublonnée en base.
 *
 * Les helpers testés sont ceux que les scripts d'import utilisent
 * réellement (scripts/sirene-commun.mts, scripts/sirene-ecriture.mts) :
 * un test de copie ne verrouillerait rien.
 */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { closePools, query } from "../src/db.js";
import {
	TRANCHE_EFFECTIF_MIN,
	decouper,
	fetchBorne,
	type ReponseHttpBorne,
} from "../../../scripts/sirene-commun.mts";
import { ecrireOrgsSirene, type OrgSirene } from "../../../scripts/sirene-ecriture.mts";
import { sirenUnique } from "./helpers/siren.js";

const sirensCrees: string[] = [];

after(async () => {
	if (sirensCrees.length > 0) {
		await query("DELETE FROM org WHERE siren = ANY($1)", [sirensCrees]).catch(() => {});
	}
	await closePools().catch(() => {});
});

function reponseHttp(status: number, retryAfter?: string): ReponseHttpBorne {
	return {
		status,
		ok: status >= 200 && status < 300,
		headers: {
			get: (nom: string) =>
				nom.toLowerCase() === "retry-after" ? (retryAfter ?? null) : null,
		},
	};
}

function orgDeTest(siren: string, nom: string): OrgSirene {
	return {
		siren,
		nom,
		slug: `${nom.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${siren}`,
		kind: "entreprise",
		sector: null,
		naf: null,
		dept: "33",
		city: "Bordeaux",
		lat: null,
		lon: null,
		effectifMin: null,
		entitySource: "sirene-test",
	};
}

// a. Découpage SCSV ---------------------------------------------------------
test("decouper : séparateur protégé par des guillemets", () => {
	assert.deepEqual(decouper('a;"b;c";d'), ["a", "b;c", "d"]);
	assert.deepEqual(decouper('x,"y,z",w'), ["x", "y,z", "w"]);
});

test("decouper : guillemets doublés rendus littéraux", () => {
	assert.deepEqual(decouper('"a""b";c'), ['a"b', "c"]);
	assert.deepEqual(decouper('"dit ""oui""";1'), ['dit "oui"', "1"]);
});

// b. Tranches d'effectif ----------------------------------------------------
test("TRANCHE_EFFECTIF_MIN : bornes basses du référentiel SIRENE", () => {
	assert.equal(TRANCHE_EFFECTIF_MIN["01"], 1);
	assert.equal(TRANCHE_EFFECTIF_MIN["12"], 20);
	assert.equal(TRANCHE_EFFECTIF_MIN["21"], 50);
	assert.equal(TRANCHE_EFFECTIF_MIN["53"], 10000);
	// Tranche non renseignée ou inconnue : aucune borne inventée.
	assert.equal(TRANCHE_EFFECTIF_MIN["NN"], undefined);
	assert.equal(TRANCHE_EFFECTIF_MIN["99"], undefined);
});

// c. Retry HTTP borné ------------------------------------------------------
test("fetchBorne : 429 puis 200 réussit en respectant Retry-After", async () => {
	const statuts = [reponseHttp(429, "1"), reponseHttp(200)];
	let appels = 0;
	const attentes: number[] = [];
	const res = await fetchBorne("https://exemple.test/naf", {
		maxTentatives: 3,
		delaiBaseMs: 100,
		delaiMaxMs: 5000,
		fetchImpl: async () => statuts[appels++] ?? reponseHttp(200),
		sleep: async (ms) => {
			attentes.push(ms);
		},
	});
	assert.equal(res.status, 200);
	assert.equal(appels, 2);
	assert.deepEqual(attentes, [1000], "Retry-After: 1 → 1000 ms");
});

test("fetchBorne : 429 persistant s'arrête après maxTentatives (pas de boucle)", async () => {
	let appels = 0;
	const attentes: number[] = [];
	await assert.rejects(
		fetchBorne("https://exemple.test/naf", {
			maxTentatives: 3,
			delaiBaseMs: 100,
			delaiMaxMs: 150,
			fetchImpl: async () => {
				appels++;
				return reponseHttp(429);
			},
			sleep: async (ms) => {
				attentes.push(ms);
			},
		}),
		/persistant après 3 tentatives/,
	);
	assert.equal(appels, 3, "exactement maxTentatives appels");
	assert.deepEqual(attentes, [100, 150], "backoff exponentiel plafonné");
});

test("fetchBorne : un 4xx définitif n'est pas réessayé", async () => {
	let appels = 0;
	const res = await fetchBorne("https://exemple.test/naf", {
		maxTentatives: 3,
		fetchImpl: async () => {
			appels++;
			return reponseHttp(404);
		},
		sleep: async () => {},
	});
	assert.equal(res.status, 404);
	assert.equal(appels, 1);
});

// d. Idempotence en base ----------------------------------------------------
test("écriture idempotente : deux exécutions du même SIREN → une seule org", async () => {
	const siren = sirenUnique("sirene-import-idempotence");
	sirensCrees.push(siren);
	const ligne = orgDeTest(siren, "Idempotence SARL");

	const premier = await ecrireOrgsSirene([ligne]);
	assert.equal(premier.inserees, 1);
	assert.equal(premier.existantes, 0);

	const second = await ecrireOrgsSirene([ligne]);
	assert.equal(second.inserees, 0);
	assert.equal(second.existantes, 1);

	const { rows } = await query<{ n: number }>(
		"SELECT count(*)::int AS n FROM org WHERE siren = $1",
		[siren],
	);
	assert.equal(rows[0]?.n, 1);
});

// e. Dédup intra-lot -------------------------------------------------------
test("dedup intra-lot : deux entrées identiques → une ligne, comptage 1", async () => {
	const siren = sirenUnique("sirene-import-dedup");
	sirensCrees.push(siren);
	const ligne = orgDeTest(siren, "Dedup SARL");

	// Sans dédup, ces deux lignes violeraient org_siren_unique_idx dans le
	// même INSERT (ou la seconde serait perdue sans être comptée).
	const bilan = await ecrireOrgsSirene([ligne, { ...ligne }]);
	assert.equal(bilan.inserees, 1);
	assert.equal(bilan.doublons, 1);
	assert.equal(bilan.existantes, 1);

	const { rows } = await query<{ n: number }>(
		"SELECT count(*)::int AS n FROM org WHERE siren = $1",
		[siren],
	);
	assert.equal(rows[0]?.n, 1);
});
