/**
 * Arrêt borné : `app.close()` bloquée ne doit plus empêcher `process.exit`.
 * Régression : le timeout ne couvrait que `closePools()`, atteint seulement
 * après un `await app.close()` sans borne — une connexion pendante gelait
 * le shutdown pour toujours.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { executerArretBorne } from "../src/shutdown.js";

// Horloges réelles délibérées : le sujet du test est l'échéance du
// planificateur (setTimeout/Date.now) ; des fake timers masqueraient
// précisément la course testée.
const jamais = () => Promise.withResolvers<never>().promise;

test("app.close() qui ne résout jamais : sortie forcée dans le délai, pools non démarrés", async () => {
	const sorties: number[] = [];
	let poolsAppeles = false;
	const erreursApp: unknown[] = [];
	const debut = Date.now();
	await executerArretBorne(0, {
		delaiMs: 60,
		fermerApp: jamais,
		fermerPools: async () => {
			poolsAppeles = true;
		},
		sortir: (code) => sorties.push(code),
		erreurApp: (e) => erreursApp.push(e),
	});
	const duree = Date.now() - debut;
	assert.deepEqual(sorties, [0]);
	assert.ok(duree < 5_000, `arrêt résolu en ${duree} ms`);
	assert.equal(poolsAppeles, false);
	assert.match(String((erreursApp[0] as Error)?.message ?? erreursApp[0]), /app\.close.*dépassé/);
});

test("chemin nominal : app.close() puis closePools(), sortie avec le code demandé", async () => {
	const ordre: string[] = [];
	const sorties: number[] = [];
	await executerArretBorne(1, {
		delaiMs: 5_000,
		fermerApp: async () => {
			ordre.push("app");
		},
		fermerPools: async () => {
			ordre.push("pools");
		},
		sortir: (code) => sorties.push(code),
	});
	assert.deepEqual(ordre, ["app", "pools"]);
	assert.deepEqual(sorties, [1]);
});

test("closePools() bloquée : sortie forcée dans le délai restant, sans dépasser le budget total", async () => {
	const sorties: number[] = [];
	const erreursPools: unknown[] = [];
	const debut = Date.now();
	await executerArretBorne(0, {
		delaiMs: 80,
		fermerApp: async () => {},
		fermerPools: jamais,
		sortir: (code) => sorties.push(code),
		erreurPools: (e) => erreursPools.push(e),
	});
	assert.deepEqual(sorties, [0]);
	assert.ok(Date.now() - debut < 5_000);
	assert.match(String((erreursPools[0] as Error)?.message ?? erreursPools[0]), /closePools.*dépassé/);
});

test("rejection tardive de app.close() abandonnée : aucun unhandledRejection", async () => {
	const abandonnee = Promise.withResolvers<never>();
	const inattendus: unknown[] = [];
	const ecoute = (r: unknown) => inattendus.push(r);
	process.on("unhandledRejection", ecoute);
	try {
		await executerArretBorne(0, {
			delaiMs: 40,
			fermerApp: () => abandonnee.promise,
			fermerPools: async () => {},
			sortir: () => {},
		});
		abandonnee.reject(new Error("trop tard"));
		// unhandledRejection est émis au tour suivant de l'event loop.
		await new Promise<void>((r) => setImmediate(r));
		await new Promise<void>((r) => setImmediate(r));
		assert.deepEqual(inattendus, []);
	} finally {
		process.off("unhandledRejection", ecoute);
	}
});
