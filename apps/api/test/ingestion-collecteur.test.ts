/**
 * Isolation par événement de la boucle server : seuls les rejets propres à
 * une ligne (contraintes PG, TypeError de sérialisation) sont absorbés avec
 * warn + continue ; toute panne infra doit remonter et avorter le cycle.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { estRejetLigneIngestion } from "../src/collecte/ingestion-collecteur.js";

test("rejet de ligne : codes PG de contrainte et TypeError absorbés", () => {
	for (const code of ["23514", "23503", "22003", "22001"]) {
		const err = Object.assign(new Error(`pg ${code}`), { code });
		assert.equal(estRejetLigneIngestion(err), true, `code ${code} = rejet de ligne`);
	}
	assert.equal(estRejetLigneIngestion(new TypeError("sérialisation")), true);
});

test("panne infra : erreur générique, code inconnu et non-objets non absorbés", () => {
	// L'erreur levée par ecrireEvenementCollecteur quand le SQL ne rend
	// aucune ligne est une anomalie driver/SQL : elle doit propager.
	assert.equal(estRejetLigneIngestion(new Error("ingestion collecteur : aucune ligne renvoyée")), false);
	assert.equal(estRejetLigneIngestion(Object.assign(new Error("down"), { code: "ECONNREFUSED" })), false);
	assert.equal(estRejetLigneIngestion(Object.assign(new Error("other"), { code: "23505" })), false);
	assert.equal(estRejetLigneIngestion(Object.assign(new Error("other"), { code: 23514 })), false);
	assert.equal(estRejetLigneIngestion(null), false);
	assert.equal(estRejetLigneIngestion("23514"), false);
	assert.equal(estRejetLigneIngestion(undefined), false);
});
