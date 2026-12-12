/**
 * GET /api/risk/organisations/:id sur la base de test dédiée.
 *
 * La route calcule le score depuis le rapport publié
 * (bench/results/organisation-risk.json) et les agrégats publics de l'org :
 * une org Nouvelle-Aquitaine sans événement répond 200 avec des signaux à
 * zéro, un id absent ou hors périmètre NA répond le 404 de la route.
 *
 * Rejouer : pnpm -F @radar/api test test/organisation-risk-route.test.ts
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import Fastify, { type FastifyInstance } from "fastify";
import { closePools, query } from "../src/db.js";
import organisationRiskRoute from "../src/routes/organisation-risk.js";
import { installErrorHandler } from "../src/errors.js";
import type { RiskSignals } from "../src/analyse/organisation-risk.js";

const TAG = `riskroute${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;

type RiskResponse = {
	orgId: number;
	score: number;
	probability: number;
	signals: RiskSignals;
	model: { generatedAt: string; auc: number };
};

const NOT_FOUND_BODY = {
	error: {
		code: "NOT_FOUND",
		message: "organisation not found in Nouvelle-Aquitaine risk scope",
		details: null,
	},
};

let app: FastifyInstance;
let naOrgId: number;
let horsNaOrgId: number;

async function insertOrg(dept: string, suffix: string): Promise<number> {
	const org = await query<{ id: number }>(
		`INSERT INTO org (name, slug, kind, sector, city, dept, website, domain, status)
		 VALUES ($1,$2,'entreprise','informatique','Ville',$3,$4,$5,'confirme') RETURNING id`,
		[
			`Organisation Risk ${suffix} ${TAG}`,
			`${TAG}-${suffix}`,
			dept,
			`https://www.${TAG}-${suffix}.example/`,
			`${TAG}-${suffix}.example`,
		],
	);
	return Number(org.rows[0].id);
}

before(async () => {
	naOrgId = await insertOrg("33", "na");
	horsNaOrgId = await insertOrg("75", "horsna");

	app = Fastify({ logger: false });
	installErrorHandler(app);
	await app.register(organisationRiskRoute, { prefix: "/api" });
	await app.ready();
});

after(async () => {
	if (app) await app.close();
	await query("DELETE FROM org WHERE id = ANY($1::int[])", [[naOrgId, horsNaOrgId]]);
	await closePools();
});

test("une organisation NA sans événement reçoit score, probabilité et signaux à zéro", async () => {
	const res = await app.inject({ method: "GET", url: `/api/risk/organisations/${naOrgId}` });
	assert.equal(res.statusCode, 200, res.body.slice(0, 300));
	const body = res.json<RiskResponse>();

	assert.equal(body.orgId, naOrgId);
	assert.ok(Number.isInteger(body.score) && body.score >= 0 && body.score <= 100, `score ${body.score}`);
	assert.ok(
		Number.isFinite(body.probability) && body.probability > 0 && body.probability < 1,
		`probability ${body.probability}`,
	);
	assert.deepEqual(body.signals, {
		ambientEvents: 0,
		ambientSources: 0,
		maxSeverity: 0,
		lastObservedDaysAgo: null,
		hasPublicDomain: 1,
		isServices: 0,
		isCommerce: 0,
		isConstruction: 0,
		isSante: 0,
		isIndustrie: 0,
	});
	assert.equal(typeof body.model.generatedAt, "string");
	assert.ok(body.model.generatedAt.length > 0);
	assert.ok(Number.isFinite(body.model.auc) && body.model.auc >= 0 && body.model.auc <= 1);
});

test("un id inexistant reçoit le 404 du périmètre de risque", async () => {
	const res = await app.inject({
		method: "GET",
		url: `/api/risk/organisations/${naOrgId + 1_000_000}`,
	});
	assert.equal(res.statusCode, 404, res.body.slice(0, 300));
	assert.deepEqual(res.json(), NOT_FOUND_BODY);
});

test("une organisation hors Nouvelle-Aquitaine reçoit le même 404", async () => {
	const res = await app.inject({ method: "GET", url: `/api/risk/organisations/${horsNaOrgId}` });
	assert.equal(res.statusCode, 404, res.body.slice(0, 300));
	assert.deepEqual(res.json(), NOT_FOUND_BODY);
});
