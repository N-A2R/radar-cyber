import { test } from "node:test";
import assert from "node:assert/strict";
import {
	dedupliquerParGroupe,
	empreinte,
	equilibrer,
	geographie,
	splitDe,
	verifierAntiFuite,
	type Geography,
} from "../../../scripts/ml/lib/dataset.js";

type Ligne = { id: string; geo: Geography | null };

/** Pool synthétique déterministe : `nbNA` lignes NA puis `nbHors` hors-NA. */
function pool(nbNA: number, nbHors: number): Ligne[] {
	const lignes: Ligne[] = [];
	for (let i = 0; i < nbNA; i++) {
		lignes.push({ id: `na-${String(i).padStart(4, "0")}`, geo: "NA" });
	}
	for (let i = 0; i < nbHors; i++) {
		lignes.push({ id: `hors-${String(i).padStart(4, "0")}`, geo: "HORS_NA" });
	}
	return lignes;
}

function equilibrerPool(lignes: readonly Ligne[], seed: string, partNA = 0.3) {
	return equilibrer<Ligne>({
		lignes,
		seed,
		partNA,
		cle: (ligne) => ligne.id,
		geographie: (ligne) => ligne.geo,
	});
}

test("geographie : code INSEE NA (33) classé NA", () => {
	assert.equal(geographie("33"), "NA");
});

test("geographie : nom de département NA (Gironde) classé NA", () => {
	assert.equal(geographie("Gironde"), "NA");
});

test("geographie : département hors NA (75) classé HORS_NA", () => {
	assert.equal(geographie("75"), "HORS_NA");
});

test("geographie : entrée absente (null, undefined, chaîne vide) donne null", () => {
	assert.equal(geographie(null), null);
	assert.equal(geographie(undefined), null);
	assert.equal(geographie(""), null);
});

test("empreinte : stable pour un couple (seed, valeur) donné", () => {
	const premiere = empreinte("graine-1", "exemple.fr");
	assert.equal(empreinte("graine-1", "exemple.fr"), premiere);
	assert.match(premiere, /^[0-9a-f]{64}$/);
});

test("empreinte : change avec la seed ou avec la valeur", () => {
	const reference = empreinte("graine-1", "exemple.fr");
	assert.notEqual(empreinte("graine-2", "exemple.fr"), reference);
	assert.notEqual(empreinte("graine-1", "autre.fr"), reference);
});

test("equilibrer : ratio visé atteint sur un pool équilibré en volume", () => {
	// 1000 NA / 1000 hors, partNA 0,3 : cible NA = round(1000 × 0,3/0,7) = 429.
	const resultat = equilibrerPool(pool(1000, 1000), "graine-ratio");
	assert.deepEqual(resultat.disponibles, { NA: 1000, HORS_NA: 1000 });
	assert.deepEqual(resultat.retenues, { NA: 429, HORS_NA: 1000 });
	assert.equal(resultat.lignes.length, 1429);
	assert.equal(resultat.partNAVisee, 0.3);
	assert.ok(Math.abs(resultat.partNA - 0.3) < 0.001, `partNA=${resultat.partNA}`);
});

test("equilibrer : la classe minoritaire est gardée en entier", () => {
	// Minorité NA : 100 NA présentes, cible théorique 429 → les 100 restent.
	const minoriteNA = equilibrerPool(pool(100, 1000), "graine-minorite");
	assert.deepEqual(minoriteNA.retenues, { NA: 100, HORS_NA: 233 });
	assert.equal(
		minoriteNA.lignes.filter((l) => l.geo === "NA").length,
		100,
	);

	// Minorité hors-NA : 100 hors présentes, cible NA 43 → les 100 restent.
	const minoriteHors = equilibrerPool(pool(1000, 100), "graine-minorite");
	assert.deepEqual(minoriteHors.retenues, { NA: 43, HORS_NA: 100 });
	assert.equal(
		minoriteHors.lignes.filter((l) => l.geo === "HORS_NA").length,
		100,
	);
});

test("equilibrer : la majorité est plafonnée quand la cible dépasse le stock minoritaire", () => {
	// 200 NA gardées en entier ; hors plafonné à round(200 / (0,3/0,7)) = 467.
	const resultat = equilibrerPool(pool(200, 1000), "graine-cap");
	assert.deepEqual(resultat.retenues, { NA: 200, HORS_NA: 467 });
	assert.ok(Math.abs(resultat.partNA - 0.3) < 0.001, `partNA=${resultat.partNA}`);

	// Cible extrême : partNA 0,9 avec 100 NA → hors plafonné à round(100/9) = 11.
	const extreme = equilibrerPool(pool(100, 1000), "graine-cap", 0.9);
	assert.deepEqual(extreme.retenues, { NA: 100, HORS_NA: 11 });
});

test("equilibrer : même seed, même sélection ; seed différente, sélection différente", () => {
	const lignes = pool(1000, 1000);
	const idsA = equilibrerPool(lignes, "graine-a").lignes.map((l) => l.id);
	const idsA2 = equilibrerPool(lignes, "graine-a").lignes.map((l) => l.id);
	const idsB = equilibrerPool(lignes, "graine-b").lignes.map((l) => l.id);
	assert.deepEqual(idsA2, idsA);
	assert.notDeepEqual(idsB, idsA);
});

test("equilibrer : une seule classe présente, tout est gardé et le ratio vaut 0 ou 1", () => {
	const queNA = equilibrerPool(pool(50, 0), "graine-seule");
	assert.equal(queNA.lignes.length, 50);
	assert.deepEqual(queNA.retenues, { NA: 50, HORS_NA: 0 });
	assert.equal(queNA.partNA, 1);

	const queHors = equilibrerPool(pool(0, 50), "graine-seule");
	assert.equal(queHors.lignes.length, 50);
	assert.deepEqual(queHors.retenues, { NA: 0, HORS_NA: 50 });
	assert.equal(queHors.partNA, 0);
});

test("equilibrer : les lignes sans géographie sont écartées", () => {
	const lignes: Ligne[] = [
		...pool(10, 10),
		{ id: "inconnu-1", geo: null },
		{ id: "inconnu-2", geo: null },
	];
	const resultat = equilibrerPool(lignes, "graine-null");
	assert.deepEqual(resultat.disponibles, { NA: 10, HORS_NA: 10 });
	assert.ok(resultat.lignes.every((l) => l.geo !== null));
});

test("equilibrer : partNA hors de l'intervalle (0, 1) lève une erreur", () => {
	for (const partNA of [0, 1, -0.1, 1.5, Number.NaN]) {
		assert.throws(
			() => equilibrerPool(pool(10, 10), "graine-invalide", partNA),
			/partNA doit être strictement entre 0 et 1/,
			`partNA=${partNA}`,
		);
	}
});

test("dedupliquerParGroupe : une seule ligne par groupe", () => {
	type LigneGroupe = { id: string; groupe: string };
	const lignes: LigneGroupe[] = [
		{ id: "a-1", groupe: "alpha.fr" },
		{ id: "a-2", groupe: "alpha.fr" },
		{ id: "a-3", groupe: "alpha.fr" },
		{ id: "b-1", groupe: "beta.fr" },
		{ id: "b-2", groupe: "beta.fr" },
		{ id: "c-1", groupe: "gamma.fr" },
	];
	const gardees = dedupliquerParGroupe(lignes, "graine-dedup", (l) => l.groupe);
	assert.equal(gardees.length, 3);
	assert.deepEqual(
		new Set(gardees.map((l) => l.groupe)),
		new Set(["alpha.fr", "beta.fr", "gamma.fr"]),
	);
	// Chaque ligne gardée vient bien du pool d'origine.
	const idsOrigine = new Set(lignes.map((l) => l.id));
	assert.ok(gardees.every((l) => idsOrigine.has(l.id)));
});

test("dedupliquerParGroupe : résultat déterministe à seed constante", () => {
	const lignes = Array.from({ length: 60 }, (_, i) => ({
		id: `ligne-${i}`,
		groupe: `groupe-${i % 7}.fr`,
	}));
	const cle = (l: (typeof lignes)[number]) => l.groupe;
	const premier = dedupliquerParGroupe(lignes, "graine-dedup", cle);
	assert.deepEqual(dedupliquerParGroupe(lignes, "graine-dedup", cle), premier);
	assert.equal(premier.length, 7);
});

test("splitDe : déterministe pour un groupe donné", () => {
	for (const groupe of ["alpha.fr", "beta.fr", "gamma.fr", "delta.fr"]) {
		assert.equal(splitDe(groupe, "graine-split"), splitDe(groupe, "graine-split"));
		assert.ok(["train", "eval"].includes(splitDe(groupe, "graine-split")));
	}
});

test("splitDe : partEval 0 met tout en train, 1 met tout en eval", () => {
	for (let i = 0; i < 25; i++) {
		const groupe = `groupe-${i}.fr`;
		assert.equal(splitDe(groupe, "graine-split", 0), "train");
		assert.equal(splitDe(groupe, "graine-split", 1), "eval");
	}
});

test("splitDe : partEval hors de [0, 1] lève une erreur", () => {
	assert.throws(() => splitDe("alpha.fr", "graine-split", -0.1), /partEval/);
	assert.throws(() => splitDe("alpha.fr", "graine-split", 1.1), /partEval/);
});

test("verifierAntiFuite : jeu propre, aucun doublon ni fuite", () => {
	const rapport = verifierAntiFuite([
		{ groupe: "alpha.fr", geographie: "NA", split: "train" },
		{ groupe: "beta.fr", geographie: "NA", split: "eval" },
		{ groupe: "gamma.fr", geographie: "HORS_NA", split: "train" },
	]);
	assert.deepEqual(rapport, {
		ok: true,
		fuitesGeographie: [],
		fuitesSplit: [],
		groupesDupliques: [],
	});
});

test("verifierAntiFuite : détecte un groupe à cheval NA / hors-NA", () => {
	const rapport = verifierAntiFuite([
		{ groupe: "alpha.fr", geographie: "NA", split: "train" },
		{ groupe: "alpha.fr", geographie: "HORS_NA", split: "train" },
		{ groupe: "beta.fr", geographie: "NA", split: "eval" },
	]);
	assert.equal(rapport.ok, false);
	assert.deepEqual(rapport.fuitesGeographie, ["alpha.fr"]);
	assert.deepEqual(rapport.fuitesSplit, []);
	assert.deepEqual(rapport.groupesDupliques, ["alpha.fr"]);
});

test("verifierAntiFuite : détecte un groupe à cheval train / eval", () => {
	const rapport = verifierAntiFuite([
		{ groupe: "alpha.fr", geographie: "NA", split: "train" },
		{ groupe: "alpha.fr", geographie: "NA", split: "eval" },
		{ groupe: "beta.fr", geographie: "HORS_NA", split: "train" },
	]);
	assert.equal(rapport.ok, false);
	assert.deepEqual(rapport.fuitesSplit, ["alpha.fr"]);
	assert.deepEqual(rapport.fuitesGeographie, []);
	assert.deepEqual(rapport.groupesDupliques, ["alpha.fr"]);
});

test("verifierAntiFuite : détecte un groupe en doublon", () => {
	const rapport = verifierAntiFuite([
		{ groupe: "alpha.fr", geographie: "NA", split: "train" },
		{ groupe: "alpha.fr", geographie: "NA", split: "train" },
		{ groupe: "beta.fr", geographie: "HORS_NA", split: "eval" },
	]);
	assert.equal(rapport.ok, false);
	assert.deepEqual(rapport.groupesDupliques, ["alpha.fr"]);
	assert.deepEqual(rapport.fuitesGeographie, []);
	assert.deepEqual(rapport.fuitesSplit, []);
});
