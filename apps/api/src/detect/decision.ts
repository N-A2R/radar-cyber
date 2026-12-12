/**
 * Client du modèle de décision `mercury-decide`, avec rotation de clés.
 *
 * L'API plafonne le débit par clé (HTTP 429) et peut aussi révoquer une clé
 * (401/403) ou connaître une panne passagère (5xx, réseau). Ce module essaie
 * donc toutes les clés disponibles dans l'ordre, met brièvement en congé une
 * clé fautive et ne promeut `preferred` qu'après une réponse exploitable.
 *
 * Toute défaillance rend `null` : les appelants reprennent alors leur règle
 * déterministe. Ce module ne lève jamais.
 */
import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const ENDPOINT = "https://api.inceptionlabs.ai/v1/decisions";
const MODEL = "mercury-decide";
const TIMEOUT_MS = 4000;

/** Congé court : une clé révoquée n'est pas réessayée à chaque événement. */
export const DECISION_KEY_COOLDOWN_MS = 15_000;

type DecisionFetch = (input: string, init?: RequestInit) => Promise<Response>;
type DecisionClientOptions = {
	/** Substitution explicite des clés, pour les tests et les environnements isolés. */
	keys?: readonly string[] | null;
	/** Transport injecté : aucun appel réseau n'est fait par les tests. */
	fetch?: DecisionFetch;
	cooldownMs?: number;
	now?: () => number;
};

let cachedKeys: string[] | null = null;
let keysOverride: readonly string[] | null = null;
let transport: DecisionFetch = (input, init) => globalThis.fetch(input, init);
let cooldownMs = DECISION_KEY_COOLDOWN_MS;
let now = (): number => Date.now();
/** Index de la dernière clé ayant répondu, pour commencer par elle. */
let preferred = 0;
const cooldownUntil = new Map<string, number>();

/** Remplace tout ou partie du client ; les clés modifient la rotation. */
export function configureDecisionClient(options: DecisionClientOptions): void {
	if ("keys" in options) {
		keysOverride = options.keys === undefined || options.keys === null ? null : [...options.keys];
		cachedKeys = null;
		preferred = 0;
		cooldownUntil.clear();
	}
	if (options.fetch) transport = options.fetch;
	if (options.cooldownMs !== undefined) cooldownMs = Math.max(0, options.cooldownMs);
	if (options.now) now = options.now;
}

/** Revient au client réel : aucun état de test ne survit à un appel. */
export function resetDecisionClient(): void {
	keysOverride = null;
	cachedKeys = null;
	transport = (input, init) => globalThis.fetch(input, init);
	cooldownMs = DECISION_KEY_COOLDOWN_MS;
	now = () => Date.now();
	preferred = 0;
	cooldownUntil.clear();
}

/** Lit les clés disponibles : environnement d'abord, puis fichiers d'omp. */
export function decisionApiKeys(): string[] {
	if (cachedKeys) return cachedKeys;
	if (keysOverride) {
		cachedKeys = [...keysOverride];
		return cachedKeys;
	}
	const keys: string[] = [];
	const push = (value: string | undefined) => {
		const trimmed = value?.trim();
		if (trimmed && trimmed.length > 8 && !keys.includes(trimmed)) keys.push(trimmed);
	};

	push(process.env.INCEPTION_API_KEY);

	const dir = join(homedir(), ".omp", "agent");
	try {
		for (const name of readdirSync(dir).sort()) {
			if (!/^inception\d*\.key$/.test(name)) continue;
			try {
				push(readFileSync(join(dir, name), "utf8"));
			} catch {
				// Fichier illisible : on passe au suivant, sans bruit.
			}
		}
	} catch {
		// Pas de répertoire : on reste sur l'environnement.
	}

	cachedKeys = keys;
	return keys;
}

/** Une clé suffit-elle pour activer la fonctionnalité ? */
export function decisionApiKey(): string | null {
	const keys = decisionApiKeys();
	return keys[preferred % keys.length] ?? null;
}

/** Durée `Retry-After` (secondes ou date HTTP) en ms, ou `null` si absente/invalide. */
function retryAfterMs(res: Response): number | null {
	try {
		const raw = res.headers?.get?.("retry-after")?.trim();
		if (!raw) return null;
		const seconds = Number(raw);
		if (Number.isFinite(seconds)) return seconds * 1000;
		const date = Date.parse(raw);
		return Number.isFinite(date) ? date - now() : null;
	} catch {
		return null;
	}
}

/** Congé d'une clé fautive : `Retry-After` quand présent, toujours borné par `cooldownMs`. */
function cooldownDuration(res?: Response): number {
	const retryAfter = res ? retryAfterMs(res) : null;
	if (retryAfter === null || !Number.isFinite(retryAfter)) return cooldownMs;
	return Math.min(Math.max(0, retryAfter), cooldownMs);
}

/** Libère le corps d'une réponse d'erreur avant de passer à la clé suivante. */
async function drainBody(res: Response): Promise<void> {
	try {
		if (typeof res.text === "function") await res.text();
	} catch {
		// Corps illisible : rien à libérer, l'échec est déjà classé.
	}
}

/** Vrai si le payload contient au moins un `choice` parsable (chaîne non vide). */
function hasParsableChoice(payload: unknown): boolean {
	if (!payload || typeof payload !== "object" || !("answers" in payload)) return false;
	const answers = payload.answers;
	if (!answers || typeof answers !== "object") return false;
	return Object.values(answers).some(
		(answer) =>
			answer !== null &&
			typeof answer === "object" &&
			"choice" in answer &&
			typeof answer.choice === "string" &&
			answer.choice.trim().length > 0,
	);
}

/**
 * Pose une question typée au modèle de décision.
 *
 * Essaie les clés une par une. Seuls les échecs transitoires (429, 5xx,
 * réseau, timeout) mettent la clé en congé — borné par `Retry-After` quand
 * il est présent. Les échecs définitifs (400/401/403, autres 4xx) et le JSON
 * invalide abandonnent la clé pour cet appel uniquement, sans congé, et sont
 * journalisés sans jamais exposer la clé. `preferred` n'est promu que si la
 * réponse servie contient un `choice` parsable. Rend `null` si aucune clé ne
 * fournit de réponse ; la signature publique reste inchangée.
 */
export async function askDecision(state: unknown, questions: unknown): Promise<unknown | null> {
	// Snapshot capturé en entrée : un reconfigure concurrent ne doit ni
	// changer les clés ni la rotation de cet appel en cours.
	const keys = [...decisionApiKeys()];
	if (keys.length === 0) return null;
	// Snapshot : preferred peut bouger pendant les appels concurrents.
	const start = preferred;

	for (let attempt = 0; attempt < keys.length; attempt++) {
		const index = (start + attempt) % keys.length;
		const key = keys[index]!;
		if ((cooldownUntil.get(key) ?? 0) > now()) continue;

		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
		// Un transport ignorant le signal ne doit pas pendre au-delà du délai.
		const { promise: deadline, reject: rejectDeadline } = Promise.withResolvers<never>();
		const deadlineTimer = setTimeout(() => {
			controller.abort();
			rejectDeadline(new Error("decision transport timeout"));
		}, TIMEOUT_MS);
		try {
			// Le corps fait partie de la course : des headers reçus ne suffisent
			// pas, `res.json()` peut pendre si le corps ne se résout jamais.
			const outcome = await Promise.race([
				(async (): Promise<
					| { ok: true; payload: unknown }
					| { ok: false; res: Response }
					| { ok: false; jsonInvalide: true }
				> => {
					const res = await transport(ENDPOINT, {
						method: "POST",
						signal: controller.signal,
						headers: {
							Authorization: `Bearer ${key}`,
							"Content-Type": "application/json",
						},
						body: JSON.stringify({ model: MODEL, state, questions }),
					});
					if (!res.ok) {
						await drainBody(res);
						return { ok: false, res };
					}
					try {
						return { ok: true, payload: await res.json() };
					} catch {
						// JSON invalide sur une clé saine : pas de congé global, on
						// abandonne cette clé pour cet appel et on essaie la suivante.
						return { ok: false, jsonInvalide: true };
					}
				})(),
				deadline,
			]);
			if (!outcome.ok) {
				if ("res" in outcome) {
					if (outcome.res.status === 429 || outcome.res.status >= 500) {
						cooldownUntil.set(key, now() + cooldownDuration(outcome.res));
					} else {
						console.warn(`decision: clé ${index} abandonnée pour cet appel (HTTP ${outcome.res.status}, sans congé)`);
					}
				} else {
					console.warn(`decision: clé ${index} abandonnée pour cet appel (JSON invalide, sans congé)`);
				}
				continue;
			}
			cooldownUntil.delete(key);
			if (hasParsableChoice(outcome.payload)) preferred = index;
			return outcome.payload;
		} catch {
			// Réseau / timeout (AbortError) : échec transitoire, congé de la clé.
			cooldownUntil.set(key, now() + cooldownMs);
		} finally {
			clearTimeout(timer);
			clearTimeout(deadlineTimer);
		}
	}
	return null;
}
