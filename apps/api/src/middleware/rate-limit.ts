/**
 * Limiteur de débit en mémoire, à fenêtre glissante exacte.
 *
 * Chaque clé garde les instants des appels acceptés ; un appel est refusé
 * quand la fenêtre contient déjà `max` instants. Contrairement à une fenêtre
 * fixe, un pic chevauchant deux fenêtres ne laisse pas passer le double.
 * L'état reste local au processus (pas de Redis) : chaque instance de l'API
 * compte ses propres appels.
 */
import type { FastifyReply, FastifyRequest } from "fastify";
import { ApiError } from "../errors.js";

export interface RateLimitOptions {
  /** Nombre d'appels acceptés par fenêtre et par clé. */
  max: number;
  /** Durée de la fenêtre, en millisecondes. */
  windowMs: number;
}

/**
 * Adresse retenue pour le quota. Fastify ne remplit `req.ips` que lorsque
 * `trustProxy` est configuré : dans ce cas `req.ip` est déjà l'adresse client
 * validée par la chaîne X-Forwarded-For de confiance. Sans configuration, on ne
 * lit jamais l'en-tête fourni par le client — sinon chacun changerait de clé
 * à volonté pour épuiser ou contourner son quota.
 */
export function adresseClient(req: FastifyRequest): string {
  const ips = (req as FastifyRequest & { ips?: readonly string[] }).ips;
  return (ips?.length ? ips[ips.length - 1] : req.ip) ?? req.socket?.remoteAddress ?? "inconnue";
}

/**
 * Agrège une IPv6 à son préfixe /64 (les 4 premiers groupes) pour la clé de
 * quota : sans cela, un client peut pivoter ses 64 derniers bits — qu'un FAI
 * lui alloue en stabilité — et obtenir un quota neuf par adresse. Format
 * court stable (« 2001:db8:0:1::/64 »). IPv4, IPv4-mappée (rendue en IPv4
 * nue) et adresse illisible (rendue telle quelle, jamais fondue dans un
 * bucket commun) sont inchangées.
 */
export function cleIpAgregee(adresse: string): string {
  const sansZone = adresse.split("%", 1)[0]!;
  if (!sansZone.includes(":")) return adresse;

  let corps = sansZone.toLowerCase();
  if (corps.includes(".")) {
    const debutV4 = corps.lastIndexOf(":") + 1;
    const octets = corps.slice(debutV4).split(".");
    if (octets.length !== 4 || octets.some((o) => !/^\d{1,3}$/.test(o) || Number(o) > 255)) return adresse;
    const [a, b, c, d] = octets.map(Number);
    corps = `${corps.slice(0, debutV4)}${((a! << 8) | b!).toString(16)}:${((c! << 8) | d!).toString(16)}`;
  }

  const parseGroupe = (partie: string): number[] | null => {
    if (partie === "") return [];
    const groupes: number[] = [];
    for (const g of partie.split(":")) {
      if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
      groupes.push(parseInt(g, 16));
    }
    return groupes;
  };
  const halves = corps.split("::");
  if (halves.length > 2) return adresse;
  const gauche = parseGroupe(halves[0]!);
  const droite = halves.length === 2 ? parseGroupe(halves[1]!) : [];
  if (gauche === null || droite === null) return adresse;

  let groupes: number[];
  if (halves.length === 2) {
    const manquants = 8 - gauche.length - droite.length;
    if (manquants < 1) return adresse;
    groupes = [...gauche, ...Array<number>(manquants).fill(0), ...droite];
  } else {
    if (gauche.length !== 8) return adresse;
    groupes = gauche;
  }

  // IPv4-mappée (::ffff:a.b.c.d) : même clé que l'IPv4 nue, pas le /64 commun.
  if (groupes.slice(0, 5).every((g) => g === 0) && groupes[5] === 0xffff) {
    return `${groupes[6]! >> 8}.${groupes[6]! & 0xff}.${groupes[7]! >> 8}.${groupes[7]! & 0xff}`;
  }
  return `${groupes.slice(0, 4).map((g) => g.toString(16)).join(":")}::/64`;
}

/** Une clé par utilisateur authentifié, sinon par IP de confiance. */
export function clientKey(req: FastifyRequest): string {
  return req.user ? `user:${req.user.id}` : `ip:${cleIpAgregee(adresseClient(req))}`;
}

/**
 * Horloge monotone de la fenêtre glissante : `performance.now()` ne recule
 * jamais (un saut arrière de l'horloge système ne prolongerait pas le
 * blocage), et le compteur du module garantit la monotonie même si
 * l'horloge sous-jacente régresse. L'origine est arbitraire : seuls les
 * écarts comptent.
 */
let dernierInstantMonotone = -Infinity;
function horlogeMonotone(): number {
  const t = performance.now();
  if (t > dernierInstantMonotone) dernierInstantMonotone = t;
  return dernierInstantMonotone;
}

export function rateLimit({ max, windowMs }: RateLimitOptions) {
  if (!Number.isInteger(max) || max < 1) throw new RangeError("rateLimit: max doit être un entier >= 1");
  if (!Number.isFinite(windowMs) || windowMs <= 0) throw new RangeError("rateLimit: windowMs doit être > 0");

  const hits = new Map<string, number[]>();
  let calls = 0;

  return async function rateLimitPreHandler(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const now = horlogeMonotone();
    const cutoff = now - windowMs;
    const key = clientKey(req);
    const timestamps = hits.get(key) ?? [];

    // On ne garde que les appels encore dans la fenêtre glissante.
    let expired = 0;
    while (expired < timestamps.length && timestamps[expired]! <= cutoff) expired++;
    if (expired > 0) timestamps.splice(0, expired);

    if (timestamps.length >= max) {
      const retryAfter = Math.min(
        Math.ceil(windowMs / 1000),
        Math.max(1, Math.ceil((timestamps[0]! + windowMs - now) / 1000)),
      );
      reply.header("Retry-After", String(retryAfter));
      throw new ApiError(429, "too many requests", { details: { retryAfter } });
    }

    timestamps.push(now);
    hits.set(key, timestamps);

    // Nettoyage paresseux des clés inactives, sans minuteur qui survit au serveur.
    if (++calls % 1000 === 0) {
      for (const [k, times] of hits) {
        if (times.length === 0 || times[times.length - 1]! <= cutoff) hits.delete(k);
      }
    }
  };
}
