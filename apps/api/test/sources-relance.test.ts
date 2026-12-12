/**
 * POST /sources/:id/collecte (relance manuelle, PR 932) :
 *  - les ids réels sont des slugs texte (`cert_fr`, `cisa_kev`…) : un slug
 *    doit être accepté, un id malformé refusé en 400 ;
 *  - la trace journal est écrite AVANT le lancement : au moment où le
 *    lanceur est appelé, la ligne de journal doit déjà être visible
 *    (commise). Si le journal refuse, la transaction lève avant tout
 *    lancement — aucune collecte ne tourne sans trace.
 *
 * Isolation : compte admin et source jetables, comme
 * `validation-corps.test.ts` ; les routes sources sont montées sur une
 * instance Fastify sans serveur ni collecteur, `lanceurCollecte` est un
 * espion injecté.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import Fastify, { type FastifyInstance } from "fastify";
import { closePools, query } from "../src/db.js";
import { hashSessionToken } from "../src/auth.js";
import { resolveUser } from "../src/middleware/auth.js";
import sourcesRoute from "../src/routes/sources.js";

const TAG = randomBytes(6).toString("hex");
const EMAIL = `relance-${TAG}@test.local`;
const TOKEN = randomBytes(24).toString("hex");
const HEADERS = { authorization: `Bearer ${TOKEN}` };
/** Slug texte façon id réel (`cert_fr`), jamais un entier. */
const SOURCE_ID = `relance_source_${TAG}`;

let app: FastifyInstance;
let userId: number;
let appelsLanceur: string[] = [];
let traceAuLancement: Promise<boolean> | null = null;

before(async () => {
	const inserted = await query<{ id: number }>(
		"INSERT INTO app_user (email, password_hash, role) VALUES ($1,'x','admin') RETURNING id",
		[EMAIL],
	);
	userId = Number(inserted.rows[0].id);
	await query(
		"INSERT INTO app_session (token, user_id, expires_at) VALUES ($1,$2, now() + interval '1 hour')",
		[hashSessionToken(TOKEN), userId],
	);
	await query(
		`INSERT INTO source (id, name, family, url, enabled)
		 VALUES ($1, $2, 'ransomware', 'https://example.invalid/relance', true)`,
		[SOURCE_ID, `Source relance test ${TAG}`],
	);

	app = Fastify({ logger: false });
	app.addHook("onRequest", async (req) => {
		const user = await resolveUser(req);
		if (user) req.user = user;
	});
	app.decorate("lanceurCollecte", (id: string) => {
		appelsLanceur.push(id);
		// Au moment du lancement, la trace journal doit déjà être commise :
		// une lecture sur une autre connexion ne voit que les lignes confirmées.
		traceAuLancement = query<{ n: number }>(
			"SELECT count(*)::int AS n FROM journal WHERE subject=$1 AND kind='source.changed'",
			[id],
		).then((r) => Number(r.rows[0]?.n ?? 0) > 0, () => false);
		return true;
	});
	await app.register(sourcesRoute, { prefix: "/api" });
	await app.ready();
});

after(async () => {
	if (app) await app.close();
	await query("DELETE FROM journal WHERE subject=$1", [SOURCE_ID]).catch(() => {});
	await query("DELETE FROM source WHERE id=$1", [SOURCE_ID]).catch(() => {});
	await query("DELETE FROM app_session WHERE user_id = $1", [userId]);
	await query("DELETE FROM app_user WHERE id = $1", [userId]);
	await closePools();
});

test("relance : un id slug texte est accepté et la trace précède le lancement", async () => {
	appelsLanceur = [];
	traceAuLancement = null;
	const res = await app.inject({
		method: "POST",
		url: `/api/sources/${SOURCE_ID}/collecte`,
		headers: HEADERS,
		payload: {},
	});
	assert.equal(res.statusCode, 202, res.body);
	assert.deepEqual(res.json(), { id: SOURCE_ID, lancee: true });
	assert.deepEqual(appelsLanceur, [SOURCE_ID]);
	assert.equal(await traceAuLancement, true, "le journal doit être commis avant le lancement");
	const trace = await query<{ payload: { transition?: string } }>(
		"SELECT payload FROM journal WHERE subject=$1 AND kind='source.changed' ORDER BY id DESC LIMIT 1",
		[SOURCE_ID],
	);
	assert.equal(trace.rows[0]?.payload?.transition, "relance");
});

test("relance : un id malformé est refusé en 400 sans lancer de collecte", async () => {
	appelsLanceur = [];
	const res = await app.inject({
		method: "POST",
		url: "/api/sources/pas.un.slug/collecte",
		headers: HEADERS,
		payload: {},
	});
	assert.equal(res.statusCode, 400, res.body);
	assert.deepEqual(appelsLanceur, []);
});

test("relance : un slug inconnu relève du 404, comme morte/reactiver", async () => {
	appelsLanceur = [];
	const res = await app.inject({
		method: "POST",
		url: `/api/sources/source_introuvable_${TAG}/collecte`,
		headers: HEADERS,
		payload: {},
	});
	assert.equal(res.statusCode, 404, res.body);
	assert.deepEqual(appelsLanceur, []);
});
