import type { FastifyInstance } from "fastify";
import { query, withTransaction } from "../db.js";
import { hashPassword, verifyPassword, newToken, hashSessionToken } from "../auth.js";
import { requireAuth, ecrireCookieSession, effacerCookieSession, sessionToken } from "../middleware/auth.js";
import { badRequest, conflict, forbidden, unauthorized } from "../errors.js";
import { z } from "zod";
import { parseBody, invalidBody } from "./body-validation.js";

const SESSION_TTL_MS = 7 * 24 * 3600 * 1000;

const RegisterBody = z.strictObject({
  email: z.string().trim().toLowerCase().pipe(z.email()),
  password: z.string().min(1).max(1000),
  role: z.enum(["admin", "analyste", "lecteur"]).optional(),
  displayName: z.string().trim().max(200).optional(),
});

const LoginBody = z.strictObject({
  email: z.string().trim().toLowerCase().pipe(z.email()),
  // Même borne que RegisterBody : aucun mot de passe créé via l'API ne peut
  // dépasser 1000 caractères, un login plus long ne peut donc jamais matcher.
  password: z.string().min(1).max(1000),
});

// Hash factice au format de `hashPassword` (sel 16 o, dérivé 64 o en hex) :
// vérifier contre lui coûte le même scrypt que pour un vrai compte.
const DUMMY_PASSWORD_HASH = `scrypt$${"0".repeat(32)}$${"0".repeat(128)}`;

const EmptyBody = z.strictObject({});

export default async function (app: FastifyInstance) {
  app.post("/auth/register", { preHandler: async (req, reply) => {
    const c = await query<{ n: number }>("SELECT count(*)::int AS n FROM app_user");
    if ((c.rows[0]?.n ?? 0) > 0) {
      await requireAuth()(req, reply);
    }
  } },
  async (req, reply) => {
    const parsed = parseBody(RegisterBody, req.body);
    if (!parsed.success) return invalidBody(reply, parsed.error);
    const body = parsed.data;
    const u = req.user;
    // Count + rôle + insert doivent être atomiques : sans verrou, deux
    // registers concurrents sur base vide liraient tous deux count = 0 et
    // créeraient deux admins (TOCTOU). Le pré-handler ci-dessus reste un
    // refus rapide ; le contrôle sous verrou est celui qui fait foi.
    const created = await withTransaction(async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", ["auth-register-bootstrap"]);
      const count = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM app_user");
      const n = count.rows[0]?.n ?? 0;
      // premier utilisateur autorisé ; sinon admin requis
      if (n > 0 && (!u || u.role !== "admin")) {
        throw forbidden("admin required");
      }
      const existing = await client.query("SELECT id FROM app_user WHERE email = $1", [body.email]);
      if (existing.rowCount) {
        throw conflict("email exists");
      }
      // premier utilisateur devient admin (bootstrap) ; impossible de choisir un autre rôle
      const finalRole = n === 0 ? "admin" : (body.role ?? "lecteur");
      const hash = await hashPassword(body.password);
      const r = await client.query<{ id: number }>(
        "INSERT INTO app_user (email, password_hash, role, display_name) VALUES ($1,$2,$3,$4) RETURNING id",
        [body.email, hash, finalRole, body.displayName ?? null]
      );
      return { id: r.rows[0].id, email: body.email, role: finalRole };
    });
    return reply.code(201).send(created);
  });

  app.post("/auth/login", { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } }, async (req, reply) => {
    const parsed = parseBody(LoginBody, req.body);
    if (!parsed.success) return invalidBody(reply, parsed.error);
    const { email, password } = parsed.data;
    const r = await query<{ id: number; password_hash: string; role: string; display_name: string | null }>(
      "SELECT id, password_hash, role, display_name FROM app_user WHERE email = $1",
      [email]
    );
    const row = r.rows[0];
    // Toujours vérifier, même sans compte : le court-circuit précédent
    // épargnait le scrypt (~35 ms) pour un e-mail inconnu, ce qui énumérait
    // les comptes par temporisation malgré le même message.
    const passwordOk = await verifyPassword(password, row?.password_hash ?? DUMMY_PASSWORD_HASH);
    if (!row || !passwordOk) {
      throw unauthorized("invalid credentials");
    }
    const token = newToken();
    const expires = new Date(Date.now() + SESSION_TTL_MS);
    // Seul le SHA-256 du token dort en base : le token lui-même ne vit que
    // chez le client.
    await query("INSERT INTO app_session (token, user_id, expires_at) VALUES ($1,$2,$3)", [hashSessionToken(token), row.id, expires.toISOString()]);
    await query("UPDATE app_user SET last_login_at = now() WHERE id = $1", [row.id]);
    // Le cookie HttpOnly est la voie du flux SSE : `EventSource` ne peut pas
    // poser d'en-tête Authorization. Le corps reste renvoyé pour les clients
    // qui gèrent eux-mêmes leur session.
    ecrireCookieSession(req, reply, token);
    return reply.send({ token, user: { id: row.id, email, role: row.role, displayName: row.display_name } });
  });

  app.post("/auth/logout", { preHandler: requireAuth() }, async (req, reply) => {
    const parsed = parseBody(EmptyBody, req.body);
    if (!parsed.success) return invalidBody(reply, parsed.error);
    // Une clé d'API n'est pas une session : elle ne peut pas révoquer de
    // jeton, et accéder à `authorization` ici provoquait un 500 (M14/NET-11).
    if (req.apiKey) throw forbidden("api key cannot revoke a session");
    const token = sessionToken(req);
    if (!token) throw unauthorized("jeton de session absent");
    await query("DELETE FROM app_session WHERE token = $1", [hashSessionToken(token)]);
    effacerCookieSession(req, reply);
    return reply.send({ ok: true });
  });

  app.get("/auth/me", { preHandler: requireAuth() }, async (req) => {
    return req.user;
  });
}
