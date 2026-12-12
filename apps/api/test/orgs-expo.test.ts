/**
 * GET /api/orgs : effectif et score d'exposition mesuré (ctem-priorite@1).
 *
 * Isolation : deux organisations jetables, supprimées dans `after` (org_score
 * part en cascade). La route pagine par (name, id) sur tout le référentiel :
 * le nom commence par un caractère de contrôle pour trier avant lui, et
 * l'offset est calculé dans le même ordre juste avant l'injection. Aucun score
 * n'est inventé : la ligne org_score est semée puis relue telle quelle.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import Fastify, { type FastifyInstance } from "fastify";
import { closePools, query } from "../src/db.js";
import orgsRoute from "../src/routes/orgs.js";

const TAG = `oe${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
/** Trie avant tout le référentiel : la page reste accessible sans offset géant. */
const PREFIXE = "\u0001";
const NOM_SCOREE = `${PREFIXE}${TAG} scoree`;
const NOM_SANS_SCORE = `${PREFIXE}${TAG} sans score`;
const orgIds: number[] = [];
let app: FastifyInstance;

async function seedOrg(name: string, effectif: number | null, score: number | null): Promise<number> {
	const r = await query<{ id: number }>(
		`INSERT INTO org (name, slug, kind, dept, effectif_min)
		 VALUES ($1,$2,'collectivite','33',$3) RETURNING id`,
		[name, `${TAG}-${orgIds.length}`, effectif],
	);
	const id = Number(r.rows[0].id);
	orgIds.push(id);
	if (score !== null) {
		await query(
			`INSERT INTO org_score (org_id, score, services, confirmees, criticite, regle, referentiel, calcule_le)
			 VALUES ($1,$2,1,0,0,'ctem-priorite@1','ctem-priorite@1',now())`,
			[id, score],
		);
	}
	return id;
}

/** Offset exact dans l'ordre de la route (ORDER BY name, id des orgs valides). */
async function offsetDe(id: number): Promise<number> {
	const r = await query<{ n: number }>(
		`SELECT count(*)::int AS n FROM org courante
		 WHERE courante.valid_to IS NULL
		   AND (courante.name, courante.id) < (SELECT cible.name, cible.id FROM org cible WHERE cible.id = $1)`,
		[id],
	);
	return Number(r.rows[0]?.n ?? 0);
}

async function ligneOrg(id: number): Promise<{ effectifMin: number | null; exposureScore: number | null } | undefined> {
	const offset = await offsetDe(id);
	const res = await app.inject({ method: "GET", url: `/api/orgs?limit=10&offset=${offset}` });
	assert.equal(res.statusCode, 200, `GET /api/orgs : ${res.body.slice(0, 200)}`);
	const lignes = res.json() as Array<{ id: number; effectifMin: number | null; exposureScore: number | null }>;
	return lignes.find((ligne) => ligne.id === id);
}

before(async () => {
	app = Fastify({ logger: false });
	await app.register(orgsRoute, { prefix: "/api" });
	await app.ready();
	await seedOrg(NOM_SCOREE, 120, 0.72);
	await seedOrg(NOM_SANS_SCORE, 42, null);
});

after(async () => {
	if (app) await app.close();
	if (orgIds.length) await query("DELETE FROM org WHERE id = ANY($1::int[])", [orgIds]);
	await closePools();
});

test("GET /api/orgs expose effectifMin et exposureScore mesurés, null sans score", async () => {
	const [idScoree, idSansScore] = orgIds;

	const avecScore = await ligneOrg(idScoree!);
	assert.ok(avecScore, "l'organisation scorée doit figurer dans sa page");
	assert.equal(avecScore.effectifMin, 120);
	assert.equal(avecScore.exposureScore, 0.72);

	const sansScore = await ligneOrg(idSansScore!);
	assert.ok(sansScore, "l'organisation non scorée doit figurer dans sa page");
	assert.equal(sansScore.effectifMin, 42);
	assert.equal(sansScore.exposureScore, null);
});
