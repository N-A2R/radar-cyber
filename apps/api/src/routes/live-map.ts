/**
 * 3D live map: snapshot of ongoing attacks and SSE feed.
 *
 * No victim personal data transits: the allowlist lives in `src/live/attacks.ts`
 * and the TLP predicate is the central one from `security/tlp.ts`. The hijacked
 * SSE response carries the same headers and access audit as the REST API.
 */
import type { FastifyInstance } from "fastify";
import { badRequest, serviceUnavailable } from "../errors.js";
import { query } from "../db.js";
import {
  formatAttackEvent,
  LIVE_WINDOW_DAYS,
  liveAttackParams,
  LIVE_ATTACK_SQL,
  LIVE_ATTACK_STREAM_SQL,
  toLiveAttack,
  type LiveAttack,
} from "../live/attacks.js";
import { auditerFluxSse } from "../security/rbac.js";
import { ecrireEntetesSse } from "../security/headers.js";

const MAX_CLIENTS = Number(process.env.LIVE_MAP_MAX_CLIENTS ?? 50);
const POLL_MS = 2000;
const IDLE_TIMEOUT_MS = Number(process.env.LIVE_MAP_IDLE_TIMEOUT_MS ?? 120_000);
const MAX_SNAPSHOT = 2000;

async function selectAttacks(afterId: number | null = null, limite = 500, stream = false): Promise<LiveAttack[]> {
  const r = await query<Record<string, unknown>>(stream ? LIVE_ATTACK_STREAM_SQL : LIVE_ATTACK_SQL, liveAttackParams(afterId, limite));
  return r.rows.map(toLiveAttack).filter((a): a is LiveAttack => a !== null);
}

function curseur(brut: unknown): number {
  if (brut === undefined || brut === null || brut === "") return 0;
  const texte = Array.isArray(brut) ? brut[0] : brut;
  if (typeof texte !== "string" || !/^\d+$/.test(texte)) throw badRequest("sinceId doit être un entier positif");
  const valeur = Number(texte);
  if (!Number.isSafeInteger(valeur)) throw badRequest("sinceId hors limites");
  return valeur;
}

export default async function (app: FastifyInstance) {
  let clients = 0;

  app.get("/live-map", async () => {
    const attacks = await selectAttacks(null, MAX_SNAPSHOT);
    return {
      capturedAt: new Date().toISOString(),
      windowDays: LIVE_WINDOW_DAYS,
      attacks,
      total: attacks.length,
    };
  });

  app.get("/live-map/stream", async (req, reply) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    let sinceId = curseur(url.searchParams.get("sinceId") ?? undefined);
    sinceId = Math.max(sinceId, curseur(req.headers["last-event-id"]));
    if (clients >= MAX_CLIENTS) throw serviceUnavailable("live map stream is full");
    clients++;
    let closed = false;
    let timer: NodeJS.Timeout | undefined;
    let heartbeat: NodeJS.Timeout | undefined;
    let stalledSince: number | null = null;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      clearInterval(heartbeat);
      clients = Math.max(0, clients - 1);
      try { reply.raw.end(); } catch { /* already closed */ }
    };
    const ecrire = (texte: string): boolean => {
      if (closed) return false;
      try {
        const accepte = reply.raw.write(texte);
        stalledSince = accepte ? null : (stalledSince ?? Date.now());
        return accepte;
      } catch {
        cleanup();
        return false;
      }
    };

    // Handlers attachés avant l'audit : un départ pendant l'`await` doit
    // libérer le compteur au lieu d'être manqué (événement déjà émis).
    req.raw.on("close", cleanup);
    req.raw.on("error", cleanup);

    try {
      await auditerFluxSse(req);
    } catch (erreur) {
      cleanup();
      throw erreur;
    }
    reply.hijack();
    try {
      ecrireEntetesSse(reply);
      ecrire(": connected\n\n");
      if (closed) return;

      let enCours = false;
      timer = setInterval(() => {
        if (closed || enCours) return;
        enCours = true;
        void (async () => {
          try {
            const attacks = await selectAttacks(sinceId, 500, true);
            for (const attack of attacks) {
              if (closed) return;
              // Le curseur avance avant l'écriture : write()==false (backpressure)
              // accepte quand même le chunk, donc le renvoyer au tick suivant
              // le dupliquerait.
              const id = Number(attack.id);
              if (Number.isFinite(id)) sinceId = Math.max(sinceId, id);
              if (!ecrire(formatAttackEvent(attack))) return;
            }
          } catch {
            cleanup();
          } finally {
            enCours = false;
          }
        })();
      }, POLL_MS);

      heartbeat = setInterval(() => {
        if (closed) return;
        if (stalledSince !== null && Date.now() - stalledSince > IDLE_TIMEOUT_MS) {
          cleanup();
          return;
        }
        ecrire(": ping\n\n");
      }, 20000);
    } catch {
      cleanup();
    }
  });
}
