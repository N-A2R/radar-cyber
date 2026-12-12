/**
 * Course au bootstrap : deux POST /auth/register simultanés sur une base sans
 * aucun compte doivent produire UN admin et un refus, jamais deux admins.
 * Avant le correctif, les deux requêtes lisaient count = 0 hors transaction et
 * inséraient chacune un admin (TOCTOU) ; la route sérialise désormais
 * count + contrôle + insert sous pg_advisory_xact_lock.
 *
 * Isolation : base jetable fournie par test/run.ts. Ce fichier part d'une
 * table app_user vide (précondition du bootstrap) puis retire les comptes
 * qu'il crée. Les autres fichiers de test créent et retirent leurs fixtures.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { closePools, query } from "../src/db.js";
import authRoute from "../src/routes/auth.js";

const SUFFIX = `${Date.now()}-${process.pid}`;
const EMAILS = [`race-a-${SUFFIX}@authtest.local`, `race-b-${SUFFIX}@authtest.local`];

async function freshApp() {
	const app = Fastify();
	await app.register(authRoute, { prefix: "/api" });
	await app.ready();
	return app;
}

test("deux inscriptions simultanées sur base vide : un seul admin, l'autre refusée", async () => {
	// Base jetable : table vide = condition du bootstrap premier-admin.
	await query("DELETE FROM app_user");
	const app = await freshApp();
	try {
		const [a, b] = await Promise.all(
			EMAILS.map((email) =>
				app.inject({
					method: "POST",
					url: "/api/auth/register",
					payload: { email, password: "secret" },
				}),
			),
		);

		const statuses = [a.statusCode, b.statusCode].sort((x, y) => x - y);
		assert.equal(
			statuses.filter((s) => s === 201).length,
			1,
			`exactement une inscription doit réussir, reçu ${statuses.join(",")}`,
		);
		const refused = statuses.find((s) => s !== 201);
		assert.ok(
			refused === 401 || refused === 403,
			`la seconde doit être refusée (401/403), reçu ${refused}`,
		);

		const { rows } = await query<{ n: number; admins: number }>(
			"SELECT count(*)::int AS n, count(*) FILTER (WHERE role = 'admin')::int AS admins FROM app_user",
		);
		assert.equal(rows[0]!.n, 1, "un seul compte doit exister");
		assert.equal(rows[0]!.admins, 1, "un seul admin doit exister");
	} finally {
		await app.close();
	}
});

after(async () => {
	await query("DELETE FROM app_user WHERE email = ANY($1)", [EMAILS]).catch(() => {});
	await closePools();
});
