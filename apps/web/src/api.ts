const BASE = "/api";

import { OfflineApiCache, type OfflineStorage } from "./offline/pwa";

function browserStorage(): OfflineStorage | null {
  try { return typeof localStorage === "undefined" ? null : localStorage; } catch { return null; }
}

/** One cache for every read-only API call in the interface. */
export const offlineCache = new OfflineApiCache(browserStorage());

/** Délai maximum d'une tentative, en millisecondes. */
const TIMEOUT_MS = 10_000;
/** Attentes avant la 2e et la 3e tentative — deux retentatives au total. */
const RETRY_DELAYS_MS = [250, 500] as const;
const MAX_ATTEMPTS = RETRY_DELAYS_MS.length + 1;

/** Clé de stockage du jeton de session. */
const TOKEN_KEY = "radar_token";

export function getAuthToken(): string | null {
  try { return localStorage.getItem(TOKEN_KEY); } catch { return null; }
}

export function authHeaders(): HeadersInit {
  const t = getAuthToken();
  return t ? { Authorization: `Bearer ${t}` } : {};
}

export type ApiErrorKind = "http" | "network" | "timeout";

/** Erreur d'API lisible : la nature du problème et, s'il y a lieu, le statut. */
export class ApiError extends Error {
  readonly kind: ApiErrorKind;
  readonly status?: number;

  constructor(message: string, kind: ApiErrorKind, status?: number) {
    super(message);
    this.name = "ApiError";
    this.kind = kind;
    this.status = status;
  }
}

function httpError(path: string, status: number): ApiError {
  const cause = status >= 500 ? "erreur du serveur"
    : status === 401 ? "session expirée"
    : "requête refusée";
  return new ApiError(`${cause} (HTTP ${status}) sur ${path}`, "http", status);
}

function networkError(path: string): ApiError {
  return new ApiError(`réseau indisponible sur ${path}`, "network");
}

function timeoutError(path: string): ApiError {
  return new ApiError(`délai de 10 s dépassé sur ${path}`, "timeout");
}

/** Conservé pour les helpers qui construisent une erreur HTTP hors du client principal. */
function apiError(path: string, status: number): ApiError {
  return httpError(path, status);
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("Requête annulée", "AbortError");
}

/** Attente interrompable : une annulation ne doit pas retenir l'UI en otage. */
function attendre(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortReason(signal));
      return;
    }
    let timer: ReturnType<typeof setTimeout>;
    const nettoyer = () => signal?.removeEventListener("abort", annuler);
    const annuler = () => {
      clearTimeout(timer);
      nettoyer();
      reject(abortReason(signal!));
    };
    timer = setTimeout(() => {
      nettoyer();
      resolve();
    }, ms);
    signal?.addEventListener("abort", annuler, { once: true });
  });
}

/**
 * Une lecture, au plus trois tentatives : erreurs réseau, timeouts et 5xx
 * seulement. Les 4xx sont des réponses définitives, jamais rejouées, et les
 * POST ne sont jamais rejoués : un 5xx ou un timeout peut suivre un effet
 * déjà commis côté serveur (création de demande, session, relance).
 */
async function request<T>(path: string, init: RequestInit, signal?: AbortSignal): Promise<T> {
  const methode = (init.method ?? "GET").toUpperCase();
  const rejouable = methode === "GET" || methode === "HEAD";
  for (let tentative = 0; ; tentative += 1) {
    if (signal?.aborted) throw abortReason(signal);
    const controller = new AbortController();
    let expire = false;
    const timer = setTimeout(() => {
      expire = true;
      controller.abort(timeoutError(path));
    }, TIMEOUT_MS);
    const onAbort = () => controller.abort(abortReason(signal!));
    signal?.addEventListener("abort", onAbort, { once: true });

    try {
      const res = await fetch(BASE + path, { ...init, signal: controller.signal });
      if (!res.ok) {
        const err = httpError(path, res.status);
        if (!rejouable || res.status < 500 || tentative === MAX_ATTEMPTS - 1) throw err;
        await attendre(RETRY_DELAYS_MS[tentative], signal);
        continue;
      }
      if (expire) throw timeoutError(path);
      const data = (await res.json()) as T;
      // Annulation ou dépassement pendant la lecture du corps : la réponse
      // tardive ne doit ni être rendue à l'appelant ni mise en cache par get().
      if (signal?.aborted) throw abortReason(signal);
      if (expire) throw timeoutError(path);
      return data;
    } catch (err) {
      if (signal?.aborted) throw abortReason(signal);
      const retryable = expire
        || err instanceof TypeError
        || (err instanceof ApiError && err.kind !== "http")
        || (err instanceof Error && err.name === "AbortError");
      if (rejouable && retryable && tentative < MAX_ATTEMPTS - 1) {
        await attendre(RETRY_DELAYS_MS[tentative], signal);
        continue;
      }
      if (err instanceof ApiError) throw err;
      throw expire ? timeoutError(path) : networkError(path);
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
    }
  }
}

function isNetworkFailure(err: unknown): boolean {
  if (err instanceof ApiError) {
    return err.kind !== "http" || err.status === 502 || err.status === 503 || err.status === 504;
  }
  if (!(err instanceof Error)) return false;
  const status = (err as { status?: number }).status;
  if (status === 502 || status === 503 || status === 504) return true;
  if (status !== undefined) return false;
  return err.name === "TypeError" || /network|fetch|offline|internet disconnected/i.test(err.message);
}

async function get<T>(path: string, signal?: AbortSignal): Promise<T> {
  try {
    const data = await request<T>(path, { headers: authHeaders() }, signal);
    offlineCache.remember("GET", path, data, 200);
    return data;
  } catch (err) {
    if (!signal?.aborted && isNetworkFailure(err)) {
      const cached = offlineCache.recall<T>("GET", path);
      if (cached) return cached.value;
    }
    throw err;
  }
}

/**
 * Téléchargement Blob sous le même plafond que request() : 10 s, abort de
 * l'appelant transmis, et retour seulement après lecture complète du corps.
 * Les en-têtes ne sont exposés qu'avec le blob, jamais avant son succès.
 */
async function fetchBlob(path: string, signal?: AbortSignal): Promise<{ blob: Blob; headers: Headers }> {
  if (signal?.aborted) throw abortReason(signal);
  const controller = new AbortController();
  let expire = false;
  const timer = setTimeout(() => {
    expire = true;
    controller.abort(timeoutError(path));
  }, TIMEOUT_MS);
  const onAbort = () => controller.abort(abortReason(signal!));
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const res = await fetch(BASE + path, { headers: authHeaders(), signal: controller.signal });
    if (!res.ok) throw apiError(path, res.status);
    const blob = await res.blob();
    if (signal?.aborted) throw abortReason(signal);
    if (expire) throw timeoutError(path);
    return { blob, headers: res.headers };
  } catch (err) {
    if (signal?.aborted) throw abortReason(signal);
    if (expire) throw timeoutError(path);
    throw err;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

/** POST authentifié (ack / resolve) : le token est relu à chaque appel. */
async function post<T>(path: string): Promise<T> {
  return request<T>(path, { method: "POST", headers: authHeaders() });
}

/** POST avec corps JSON ; le jeton est joint quand il existe (login : aucun). */
async function postJson<T>(path: string, body: unknown): Promise<T> {
  return request<T>(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders() },
    body: JSON.stringify(body),
  });
}

/** Utilisateur renvoyé par `POST /auth/login`. */
export type AuthUser = {
  id: number;
  email: string;
  role: string;
  displayName: string | null;
};

/** Réponse de `POST /auth/login`. */
export type LoginResponse = { token: string; user: AuthUser };

/** Mémorise le jeton de session (même clé que `getAuthToken`). */
export function setAuthToken(token: string): void {
  try { localStorage.setItem(TOKEN_KEY, token); } catch { /* stockage indisponible */ }
}

/** Oublie le jeton de session. */
export function clearAuthToken(): void {
  try { localStorage.removeItem(TOKEN_KEY); } catch { /* stockage indisponible */ }
  offlineCache.clear();
}

/** Compteur « organisations reliées » affiché sur l'accueil. */
export type OrgsLiees = {
  semaine: number;
  total: number;
  enAttente: number;
  examinees: number;
  parDepartement: { dept: string; n: number }[];
};

/** Un relevé quotidien du compteur « organisations reliées ». */
export type HistoriquePoint = {
  jour: string;
  semaine: number;
  total: number;
  enAttente: number;
  examinees: number;
};
export type Org = {
  id: number;
  name: string;
  slug: string;
  kind: string;
  sector: string | null;
  city: string | null;
  dept: string | null;
  /** Domaine officiel, quand il est connu : sert de lien de vérification. */
  domain?: string | null;
  lat: number | null;
  lon: number | null;
  eventCount: number;
};

export type Event = {
  id: string;
  dedupKey: string;
  family: string;
  assertionType: string;
  title: string;
  summary: string | null;
  observedAt: string | null;
  severity: number;
  confidence: string | null;
  sourceId: string;
  sourceUrl: string | null;
  evidence?: unknown;
  geoType: string;
  lat: number | null;
  lon: number | null;
  orgId: number | null;
  /** Vrai si l'événement touche une organisation ou une entité de la région. */
  regional: boolean;
  /**
   * Quand cela s'est passé, et à quel point on le sait. Séparé de la confiance
   * à dessein : un fait peut être récent et incertain, ou ancien et certain.
   */
  fraicheur?: Fraicheur;
  /** À quel point on peut y croire, et pourquoi. */
  confiance?: Confiance;
};

/** Monthly count returned by GET /map/timeline/buckets. */
export type MapTimelineBucket = { key: string; from: string; to: string; count: number };

export type MapTimelineBuckets = {
  buckets: MapTimelineBucket[];
  total: number;
  region: string;
  bounds: { minLat: number; maxLat: number; minLon: number; maxLon: number };
};

/** Only public event fields needed to draw a point; no summaries or victim data. */
export type MapTimelineEvent = Pick<Event,
  "id" | "title" | "family" | "assertionType" | "severity" | "confidence"
  | "sourceId" | "sourceUrl" | "orgId" | "lat" | "lon" | "observedAt">;

export type MapTimelineEvents = {
  bucket: string;
  events: MapTimelineEvent[];
  total: number;
  truncated: boolean;
};

/** Précision de la date : publiée par la source, déduite du texte, ou collecte. */
export type PrecisionDate = "certaine" | "deduite" | "collecte";

export type Fraicheur = {
  ageJours: number | null;
  precision: PrecisionDate;
  classe: "frais" | "recent" | "ancien" | "inconnu";
  /** Phrase courte : « il y a 3 j », « aujourd'hui · date de collecte ». */
  libelle: string;
};

export type Confiance = {
  note: number;
  niveau: "etabli" | "plausible" | "fragile";
  raisons: string[];
  sourcesDistinctes: number;
  libelle: string;
};

export type Source = {
  id: string;
  name: string;
  family: string;
  url: string;
  kind: "narrative" | "indicator";
  format: string;
  enabled: boolean;
  intervalSec: number;
  lastOkAt: string | null;
  /** Dernier fait produit (ISO) ; absent sur un serveur antérieur à ce champ. */
  lastEventAt?: string | null;
  lastErrorAt: string | null;
  lastError: string | null;
  itemsTotal: number | null;
  lastItems: number | null;
  ok: boolean;
  /** Désactivation : datée et motivée, ou jamais désactivée. */
  disabledAt: string | null;
  disabledReason: string | null;
  /** Entrées lues par le collecteur sur 30 jours ; `null` = aucune mesure. */
  entrees: number | null;
  /** Entrées écartées par la porte ou le contrat, sur 30 jours. */
  rejets: number | null;
  /** Événements attribués à la source sur 30 jours. */
  evenements30j: number;
  /** Événements attribués à la source, tout l'historique. */
  evenementsTotal: number;
  /** Dernier passage du collecteur, quel qu'en soit le résultat. */
  dernierRun: string | null;
  dernierRunStatut: string | null;
  /** Part des entrées lues devenues un événement ; `null` = jamais mesuré. */
  rendement: number | null;
  /** Motifs de rejet agrégés du dernier run : `{ hors_sujet: 34, presse: 6 }`. */
  motifs: Record<string, number> | null;
  /** Motif qui coûte le plus d'entrées — celui qui explique le silence. */
  motifDominant: string | null;
  /** Faits distincts où la source apparaît (180 j, organisations rattachées). */
  faits?: number;
  /** Faits où elle est la seule à parler : sa contribution propre. */
  faitsUniques?: number;
  /** Part de ses faits qu'elle porte seule, en pourcentage. */
  partUniquesPct?: number;
  /** Heures médianes d'arrivée après le premier signalement. */
  retardMedianHeures?: number | null;
  /** Faits où elle a parlé la première. */
  primeurs?: number;
};

/** Une ligne des classements de GET /api/sources/dashboard. */
export type SourceRendement = {
  id: string;
  name: string;
  family: string;
  entrees: number;
  evenements: number;
  /** Ratio événements / entrées sur 30 jours ; null si rien n'a été lu. */
  rendement: number | null;
};

/** Réponse de GET /api/sources/dashboard : tous les nombres sont calculés en base à l'appel. */
export type SourcesDashboard = {
  generatedAt: string;
  fenetreJours: number;
  fenetreRendementJours: number;
  seuilLenteMs: number;
  limiteClassement: number;
  totalSources: number;
  etats: { ok200: number; muette: number; morte: number; lente: number; dormante: number };
  meilleures: SourceRendement[];
  pires: SourceRendement[];
  evolution: { date: string; evenements: number; entrees: number; sourcesActives: number }[];
  collecte: { dureeTotaleMs: number; runs: number };
};

/**
 * Ce que vaut une source, au-delà de « elle répond ».
 *
 * - `productive` : elle a rendu au moins un événement sur la fenêtre ;
 * - `vide`       : elle lit des entrées et n'en retient aucune — la porte ou
 *                  le parseur est en cause, pas la source ;
 * - `muette`     : elle est passée au collecteur sans rien lire ;
 * - `inconnue`   : aucun passage mesurable. À ne surtout pas lire comme « nulle ».
 */
export type SourceYield = "productive" | "vide" | "muette" | "inconnue";

export function sourceYield(source: Pick<Source, "entrees" | "evenements30j" | "evenementsTotal" | "lastOkAt" | "dernierRun">): SourceYield {
  if (source.evenements30j > 0) return "productive";
  if (source.entrees !== null && source.entrees > 0) return "vide";
  if (source.dernierRun !== null) return "muette";
  if (source.evenementsTotal > 0) return "inconnue";
  return source.lastOkAt ? "muette" : "inconnue";
}

/**
 * Traduction des motifs de rejet du collecteur.
 *
 * Le motif brut est technique (`contrat:famille-inconnue`, `hors_sujet`) : sur
 * un écran, il doit dire ce qu'il coûte. Un motif inconnu est affiché tel quel,
 * en dernier recours — mieux vaut un mot bizarre qu'un silence.
 */
export const MOTIF_LABEL: Record<string, string> = {
  hors_sujet: "hors sujet (porte de pertinence)",
  presse: "non cyber (classé presse)",
  menu_path: "entrée de menu (lien de navigation)",
  menu_token: "entrée de menu (libellé seul)",
  menu_source: "entrée de menu (nom de la source)",
  warninglist: "indicateur légitime (warninglist)",
  non_actionnable: "indicateur non actionnable pour nos actifs",
  doublon: "doublon dans le même flux",
};

/** Libellé lisible d'un motif de rejet. Tolère l'absence : un serveur plus
 * ancien ne renvoie pas ce champ, et l'écran doit rester lisible. */
export function motifLabel(motif: string | null | undefined): string {
  if (typeof motif !== "string" || motif === "") return "non mesuré";
  if (motif.startsWith("contrat:")) return `refusé par le contrat (${motif.slice(8)})`;
  return MOTIF_LABEL[motif] ?? motif;
}

/** État de santé d'une source, dérivé de ses dates de succès et d'erreur. */
export type SourceStatus = "ok" | "error" | "pending";

/**
 * Détermine l'état d'une source :
 * - "error"   : une erreur est renseignée (la plus récente) ;
 * - "pending" : jamais collectée (ni succès ni erreur) ;
 * - "ok"      : un succès sans erreur.
 */
export function sourceStatus(source: Pick<Source, "lastOkAt" | "lastErrorAt">): SourceStatus {
  if (source.lastErrorAt) return "error";
  if (source.lastOkAt) return "ok";
  return "pending";
}

/** Vue Nouvelle-Aquitaine : agrégats par département (GET /api/na/overview). */
export type NaOverview = {
	depts: { dept: string; orgs: number; orgsAvecEvenement: number; evenements: number }[];
	/** Dernier passage de collecte (ISO) — « il y a X » se calcule côté client. */
	derniereCollecte: string | null;
	total: { orgs: number; orgsAvecEvenement: number; evenements: number; deptsSansEvenement: string[] };
};

/** Une ligne du fil d'événements d'un département (GET /api/na/events?dept=NN). */
export type NaEvenement = {
	id: number;
	title: string;
	family: string;
	observedAt: string | null;
	collectedAt: string;
	source: string;
	orgId: number;
	orgName: string;
};

export type NaFil = {
	dept: string;
	events: NaEvenement[];
};

export type Stats = {
  orgs: number;
  events: number;
  indicators: number;
  sources: { total: number; active: number; ok: number; err: number };
  byFamily: { family: string; n: number }[];
  byAssertion: { assertion_type: string; n: number }[];
};

/** Ligne de l'écran « Aujourd'hui » (GET /api/today). */
export type TodayEvent = {
  id: number | string;
  titre: string;
  famille: string;
  severite: number;
  date: string | null;
  dateSource: "observee" | "collecte";
  source: string;
  url: string | null;
  orgId: number | null;
  organisation: string | null;
  dept: string | null;
};

/** Compteurs et fil de GET /api/today : une seule vérité, côté serveur. */
export type TodayResponse = {
  compteurs: {
    evenements24h: number;
    organisations7j: number;
    derniereCollecte: string | null;
  };
  evenements: TodayEvent[];
};

/** Département du fil « Aujourd'hui » (GET /api/today/departements). */
export type DeptStat = { dept: string; evenements: number; organisations: number };

/** Réponse de GET /api/today/departements : un département = un filtre utile. */
export type StatsDepartements = { departements: DeptStat[] };

/** Response of GET /api/couverture: a frozen measurement and its breakdowns. */
export type CouverturePublique = {
  dateCalcul: string;
  hashCorpus: string;
  fenetre: { debut: string; fin: string };
  global: CouvertureLigne;
  parMotif: Array<{ motif: string; incidents: number; part: number }>;
  parDepartement: Array<CouvertureLigne & { departement: string }>;
  parType: Array<CouvertureLigne & { type: string }>;
};

/** Une ligne de barre empilée : un département, réparti par famille. */
export type CorpusDepartment = {
  /** Code INSEE, ou "" pour les sources sans département inférable. */
  department: string;
  label: string;
  total: number;
  families: Record<string, number>;
};
export type CorpusIncident = {
  id: string;
  title: string;
  organisation: string | null;
  department: string | null;
  date: string | null;
  type: string;
  family: string;
  sourceName: string;
  sourceUrl: string | null;
};

/** Réponse de GET /api/corpus/stats : un seul appel pour tout l'écran Corpus. */
export type CorpusStats = {
  generatedAt: string;
  windowHours: number;
  totals: { sources: number; sourcesLocalised: number; organisations: number; incidents: number };
  families: string[];
  byDepartment: CorpusDepartment[];
  domainCoverage: { withDomain: number; organisations: number; percent: number | null };
  /** Croissance des événements ingérés sur 24 h vs les 24 h précédentes. */
  sinceLastReport: {
    windowHours: number;
    newEvents: number;
    previousEvents: number;
    change: number;
    percentChange: number | null;
    comparedTo: string;
  };
  recentIncidents: CorpusIncident[];
};
/** Compteurs de preuve WARC exposés par GET /api/warc/proofs (métadonnées seulement). */
export type WarcProofStats = {
  scope: string;
  definition: string;
  eligibleFacts: number;
  factsWithArchivableProof: number;
  target: number;
  coveragePercent: number;
  warcFiles: number;
  warcBytes: number;
  invalidProofs: number;
  recent: Array<{
    eventId: string;
    sourceUrl: string;
    recordId: string;
    sha256: string;
    capturedAt: string;
  }>;
  generatedAt: string;
};

/** Nature d'un nœud du graphe relationnel (GET /api/graph). */
export type GraphNodeKind =
  | "org"
  | "event"
  | "source"
  | "family"
  | "dept"
  | "group"
  | "asset"
  | "ip";

/**
 * Nœud du graphe. Les champs optionnels sont portés par l'API quand ils sont
 * mesurés en base (jamais inférés par correspondance de texte).
 */
export type GraphNode = {
  id: string;
  label: string;
  kind: GraphNodeKind | string;
  family?: string;
  severity?: number;
  observedAt?: string | null;
  sourceId?: string;
  sourceUrl?: string | null;
  assertionType?: string;
  orgKind?: string;
  city?: string | null;
  dept?: string | null;
  url?: string | null;
  /** Période de validité portée par GET /api/graph/temporal. */
  validFrom?: string;
  validTo?: string | null;
};

/** Types de liens : structurelle (`rattache`), rattachement mesuré
 *  (`has_event`, `targeted_by`, `reported_by`) ou relation enregistrée
 *  (`exploits`, `uses_infra`, `owned_by`, …). */
export type GraphLink = {
  source: string;
  target: string;
  type: string;
  validFrom?: string;
  validTo?: string | null;
};

export type Graph = { nodes: GraphNode[]; links: GraphLink[] };

/** Réponse de GET /api/health : vitalité du backend et id des sources connues. */
export type Health = {
  ok: boolean;
  sources: string[];
};

/** Réponse de GET /api/health/detail : état du système en une requête. */
export type HealthDetail = {
  ok: boolean;
  generatedAt: string;
  windowDays: 7;
  sources: {
    declared: number;
    enabled: number;
    actives7j: number;
    muettes7j: number;
  };
  events24h: number;
  orgs7j: number;
  queues: { pending: number; reviewed: number; promoted: number };
  families: {
    family: string;
    lastEventAt: string | null;
    ageHours: number | null;
    ageDays: number | null;
    tone: "green" | "orange" | "red";
  }[];
};

/** Une ligne de `GET /api/health/sources` : la flotte est paginée côté API. */
export type LigneSourceSante = {
  id: string;
  name: string;
  family: string;
  url: string;
  enabled: boolean;
  status: SourceStatus;
  lastOkAt: string | null;
  lastErrorAt: string | null;
  lastError: string | null;
  lastItems: number | null;
};

/** Filtres et page demandés à `GET /api/health/sources`. */
export type HealthSourcesQuery = {
  family?: string | null;
  status?: SourceStatus | null;
  q?: string | null;
  page?: number;
  pageSize?: number;
  sort?: "status" | "name" | "family" | "lastOkAt" | "lastError" | "lastItems";
  dir?: "asc" | "desc";
};

/** Résumé SQL + une seule page de sources (GET /api/health/sources). */
export type HealthSources = {
  ok: true;
  generatedAt: string;
  total: number;
  counts: Record<SourceStatus, number>;
  families: { family: string; sources: number }[];
  matching: number;
  page: number;
  pageSize: number;
  pages: number;
  items: LigneSourceSante[];
};

/** Réponse de GET /api/health/causes : répartition réelle des causes de rougeur. */
export type HealthCauses = {
  ok: true;
  generatedAt: string;
  rouges: number;
  sansTrace: number;
  stockage: {
    causeStockee: boolean;
    explication: string;
    champPropose: { table: string; colonne: string; definition: string };
  };
  causes: {
    code: "404" | "403" | "5xx" | "timeout" | "parse" | "vide";
    libelle: string;
    sources: number;
    exemples: { source: string; detail: string }[];
    origine: "message_erreur" | "compteur_run";
    regle: string;
  }[];
};

/** Réponse de GET /api/collecte/metrics : supervision des cycles de collecte. */
export type CollecteResume = {
  cycles: number;
  cyclesEchoues: number;
  dureeMoyenneMs: number;
  dureeMaxMs: number;
  sourcesOk: number;
  sourcesError: number;
  itemsIn: number;
  itemsNew: number;
  memoireMaxOctets: number;
};

export type CycleCollecte = {
  id: number;
  startedAt: string;
  finishedAt: string;
  dureeMs: number;
  statut: "ok" | "degraded" | "error";
  sourcesOk: number;
  sourcesError: number;
  itemsIn: number;
  itemsNew: number;
  memoireRssOctets: number;
  memoireHeapOctets: number;
  memoireDeltaOctets: number;
  erreur: string | null;
};

export type AlerteSupervision = {
  id: number;
  ruleId: string;
  titre: string;
  severite: number;
  statut: string;
  sourceId: string | null;
  cycleId: number | null;
  createdAt: string;
};

export type CollecteMetrics = {
  generatedAt: string;
  fenetreHeures: 24;
  resume: CollecteResume;
  cycles: CycleCollecte[];
  alertes: AlerteSupervision[];
};

/** Arc géographique pour la carte 3D (GET /api/flows). */
export type FlowArc = {
  id: string;
  from: { lat: number; lon: number; label: string };
  to: { lat: number; lon: number; label: string };
  family: string;
  severity: number;
  observedAt: string | null;
  title: string;
  sourceUrl: string | null;
};

/** Réponse de GET /api/flows. */
export type Flows = {
  arcs: FlowArc[];
  total: number;
  truncated: boolean;
};

export type AlertStatus = "open" | "ack" | "resolved";

/** Note de confiance d'une alerte (roadmap phase 2), calculée côté API. */
export type AlertConfidence = {
  score: number;
  status: "verifie" | "a_verifier";
  components: {
    source_reliability: number;
    assertion_strength: number;
    attachment_quality: number;
    corroboration: number;
  };
};

/** Ligne de `GET /api/alerts` : alerte + jointures événement / indicateur / org. */
export type Alert = {
  id: number;
  rule_id: string;
  title: string;
  severity: number;
  status: AlertStatus;
  event_id: number | null;
  indicator_id: number | null;
  org_id: number | null;
  evidence: unknown;
  scope?: "organization_incident" | "regional_advisory";
  confidence?: AlertConfidence;
  created_at: string;
  updated_at: string;
  acked_at: string | null;
  acked_by: number | null;
  event_title: string | null;
  event_family: string | null;
  indicator_type: string | null;
  indicator_value: string | null;
  org_name: string | null;
};

/** Ligne de `GET /api/alerts/stats` : une entrée par couple statut × sévérité. */
export type AlertStatRow = {
  status: AlertStatus;
  severity: number;
  count: string;
};

export type AlertQuery = {
  status?: AlertStatus;
  severity?: number;
  limit?: number;
};

/** Branches enrichies d'un indicateur (whois, DNS, certificats, réputation…). */
export type Enrichment = {
  errors: string[];
  domain?: {
    registrar?: string;
    created?: string;
    expires?: string;
    updated?: string;
    nameServers?: string[];
    status?: string[];
  } | null;
  dns?: { a?: string[]; aaaa?: string[] } | null;
  certs?: { name: string; issuer: string; notBefore: string; notAfter: string }[] | null;
  reverse?: string[] | null;
  reputation?: unknown;
};

/** Réponse de `GET /api/enrich/indicator/:id`. */
export type IndicatorEnrichment = {
  indicator: {
    id: string;
    type: string;
    value: string;
    confidence?: string | null;
    first_seen?: string | null;
    source_id?: string;
  } | null;
  enrichment: Enrichment;
  score: number;
  error?: string;
};

/** Événement brut tel que renvoyé par `GET /api/enrich/events/:id`. */
export type EnrichedEvent = {
  id: string;
  dedup_key: string;
  family: string;
  assertion_type: string;
  title: string;
  summary: string | null;
  observed_at: string | null;
  collected_at: string | null;
  severity: number;
  confidence: string | null;
  source_id: string;
  source_url: string | null;
  evidence?: unknown;
  geo_type: string;
  lat: number | null;
  lon: number | null;
  org_id: number | null;
  fraicheur?: Fraicheur;
  confiance?: Confiance;
};

/**
 * Pourquoi l'événement a été rattaché à cette organisation — ou pas.
 *
 * `motif` est la valeur brute du moteur, `libelle` sa traduction. On garde les
 * deux : le libellé change avec la langue de l'interface, le motif se rejoue.
 * `indecis` est vrai quand le moteur n'a pas pu essayer (référentiel
 * indisponible) : l'absence de rattachement n'est alors pas un verdict.
 */
export type RattachementExplication = {
  motif: string;
  libelle: string;
  alias: string | null;
  confiance: number;
  moteur: string;
  candidats: { id: number; name: string }[];
  indecis: boolean;
};

/** Réponse de `GET /api/enrich/events/:id`. */
export type EventEnrichment = {
  event: EnrichedEvent | null;
  indicators: { id: string; type: string; value: string }[];
  org: Org | null;
  enrichment: Enrichment | null;
  /** Absent des événements ingérés avant que le pourquoi soit conservé. */
  rattachement?: RattachementExplication | null;
  error?: string;
};

/** Actif (domaine, sous-domaine, IP…) rattaché à une organisation. */
export type OrgAsset = {
  value: string;
  kind: string;
  /** Première observation renvoyée par GET /api/orgs/:id (champ SQL first_seen). */
  firstSeen: string | null;
  source: string | null;
};

/** Compteur d'actifs par type. */
export type OrgAssetKind = { kind: string; n: number };

/** Compteur d'événements par famille. */
export type OrgEventFamily = { family: string; n: number };

/** Revendication (ligne de quarantaine) rattachée à une organisation. */
export type OrgClaim = {
  id: number;
  source: string;
  orgHint: string | null;
  groupe: string | null;
  tlp: string;
  claimedAt: string | null;
};

/** Point de la courbe d'exposition : un mois et son nombre d'événements. */
export type OrgExposurePoint = { month: string; count: number };

/** Organisation reliée à la fiche par un rattachement hiérarchique. */
export type OrgLien = {
  id: number;
  name: string;
  kind: string;
  relation: "mere" | "etablissement";
};

/** Ligne d'événement telle que renvoyée par la fiche (20 plus récents). */
export type OrgEventRecent = {
  id: string;
  title: string;
  family: string;
  severity: number;
  observedAt: string | null;
};

/** Réponse de `GET /api/orgs/:id` : fiche complète d'une organisation. */
/** Une source qui a parlé d'un fait, et quand. */
export type SourceGroupe = {
  sourceId: string;
  premiereDate: string;
  /** Vrai pour la source qui a révélé le fait. */
  estPremier: boolean;
  /** Heures après le premier signalement. */
  delaiHeures: number;
  evenements: number;
  /** `null` = la source ne se prononce pas sur la gravité. */
  graviteMax: number | null;
  assertion: string;
};

/** Un fait, reconstitué à partir de plusieurs lignes d'événements. */
export type FaitGroupe = {
  cle: string;
  family: string;
  orgId: number | null;
  titre: string;
  debut: string;
  fin: string;
  sources: SourceGroupe[];
  sourcesDistinctes: number;
  force: "isole" | "corrobore" | "etabli";
};

/** Deux sources qui ne disent pas la même chose du même fait. */
export type Desaccord = {
  cle: string;
  orgId: number | null;
  family: string;
  objet: "gravite" | "nature";
  description: string;
  positions: { sourceId: string; valeur: string }[];
};

export type Historique = {
  premier: string | null;
  dernier: string | null;
  faits: number;
  parMois: { mois: string; faits: number }[];
  tendance: "nouveau" | "en hausse" | "stable" | "en baisse" | "ancien";
  familles: { family: string; faits: number }[];
  sources: string[];
};

export type Corroboration = {
  resume: {
    faits: number;
    evenements: number;
    sources: number;
    corrobores: number;
    isoles: number;
    desaccords: number;
  };
  groupes: FaitGroupe[];
  desaccords: Desaccord[];
};

export type OrgDetail = {
  org: Org;
  /** Noms alternatifs actifs (table org_alias). */
  aliases: string[];
  /** Domaines et sous-domaines connus, dédupliqués. */
  domains: string[];
  /** Organisations mère / établissements rattachés. */
  relatedOrgs: OrgLien[];
  /** Nombre de sources distinctes ayant produit un événement rattaché. */
  sourceCount: number;
  assets: { total: number; byKind: OrgAssetKind[]; recent: OrgAsset[] };
  events: { total: number; byFamily: OrgEventFamily[]; recent: OrgEventRecent[] };
  claims: { total: number; recent: OrgClaim[] };
  exposure: OrgExposurePoint[];
  /** Absent des serveurs antérieurs à l'analyse multi-sources. */
  corroboration?: Corroboration;
  /** Absent des serveurs antérieurs au profil historique. */
  historique?: Historique;
  /** Réponses publiées au titre du droit de réponse (serveur récent). */
  rectifications?: RectificationsOrg;
};

/** Motif d'une demande de rectification (droit de réponse, RGPD). */
export type MotifRectification = "inexactitude" | "omission" | "suppression" | "autre";

/** Réponse publiée, affichée sur la fiche de l'organisation. */
export type RectificationPubliee = {
  id: number;
  reference: string;
  organisation: string;
  motif: MotifRectification;
  message: string;
  publishedAt: string | null;
  decisionMotif: string | null;
};

export type RectificationsOrg = { total: number; items: RectificationPubliee[] };

/** Corps envoyé par une organisation nommée pour demander une rectification. */
export type DemandeRectification = {
  orgId: number;
  organisation: string;
  contactNom?: string;
  email: string;
  domaine?: string;
  motif: MotifRectification;
  message: string;
  pieceJointeRef?: string;
};

export type AccuseRectification = {
  id: number;
  reference: string;
  statut: string;
  createdAt: string;
  prochaineEtape: string;
};

/** Alerte poussée par le flux SSE (`event: alert`). */
export type LiveAlert = {
  id: number;
  rule_id: string;
  title: string;
  severity: number;
  status: string;
  event_id: number | null;
  indicator_id: number | null;
  org_id: number | null;
  scope: string | null;
  created_at: string;
};

/** Réponse de `GET /api/search` : trois natures, plafonnées à 20 chacune. */
export type SearchResponse = {
  orgs: Array<Pick<Org, "id" | "name" | "slug" | "kind" | "city" | "dept"> & { domain: string | null }>;
  events: Event[];
  indicators: Array<{
    id: number;
    type: string;
    value: string;
    firstSeen: string | null;
    lastSeen: string | null;
    tlp: string;
    confidence: string | null;
    sourceId: string;
  }>;
};

/** Une facette : valeur et nombre d'organisations, hors filtre de sa dimension. */
export type DirectoryFacet = { value: string; count: number };

export type DirectoryQuery = {
  q?: string;
  kind?: string | null;
  sector?: string | null;
  dept?: string | null;
  withEvents?: boolean;
  withoutEvents?: boolean;
  sort?: string;
  dir?: "asc" | "desc";
  page?: number;
  limit?: number;
};

/** Une ligne d'annuaire, avec la trace de la correspondance quand on cherche. */
export type DirectoryRow = Org & {
  /** Identifiant officiel (FINESS, UAI, SIREN) et sa source. */
  entityCode?: string | null;
  entitySource?: string | null;
  website?: string | null;
  domain?: string | null;
  score?: number;
  reason?: "exact-code" | "exact" | "exact-alias" | "prefix" | "prefix-alias" | "tokens" | "substring" | "fuzzy";
  matchedAlias?: string | null;
};

export type DirectoryResponse = {
  rows: DirectoryRow[];
  total: number;
  page: number;
  limit: number;
  facets: { kind: DirectoryFacet[]; sector: DirectoryFacet[]; dept: DirectoryFacet[] };
  /** Présélection plafonnée : totaux et facettes approchés, l'UI doit le dire. */
  truncated: boolean;
  tookMs: number;
};

/** Corps brut d'un fait de quarantaine, exposé sans filtrage (niveau 4). */
export type QuarantineRaw = {
  id: number;
  rawBody: string | null;
  extracted: unknown;
  source: string;
  sourceUrl: string | null;
  tlp: string | null;
};

/** Un fait de quarantaine, priorisé, avec la trace de son score. */
export type ReviewRow = {
  id: number;
  source: string;
  sourceUrl: string;
  groupe: string | null;
  orgHint: string | null;
  claimedAt: string | null;
  receivedAt: string;
  tlp: string;
  status: string;
  promoted: boolean;
  promotedBy: string | null;
  promotedAt: string | null;
  hasDescription: boolean;
  triage: {
    score: number;
    bucket: "chaud" | "tiede" | "froid";
    suggested: "promote" | "review" | "reject";
    reasons: Array<{ label: string; weight: number }>;
    declaredCountry: string | null;
    domainOnly: boolean;
    disagreement: boolean;
    referentialGap: boolean;
  };
  org: { id: number; name: string; kind: string; city: string | null } | null;
  orgConfidence: number | null;
  review: Array<{ at: string; by: string; action: string; reason: string | null }>;
  /** Présents sur la file humaine enrichie du serveur ; absents sur la file brute. */
  candidates?: Array<{
    id: number;
    name: string;
    score: number;
    via: "domain" | "name";
    city: string | null;
    dept: string | null;
  }>;
  rejectRule?: string | null;
  city?: string | null;
  dept?: string | null;
};

export type ReviewQueueResponse = {
  rows: ReviewRow[];
  total: number;
  page: number;
  limit: number;
  window: number;
  truncated: boolean;
  facets: {
    source: DirectoryFacet[];
    groupe: DirectoryFacet[];
    bucket: DirectoryFacet[];
    status: DirectoryFacet[];
  };
  counts: { pending: number; reviewed: number; rejected: number; promoted: number };
  tookMs: number;
};

/** Who saw what, when: the append-only custody chain of one event. */
export type CustodyChain = {
  subject: string;
  regional: boolean;
  complete: boolean;
  missing: string[];
  source: string | null;
  sourceUrl: string | null;
  observedAt: string | null;
  links: {
    who: string;
    what: string;
    when: string | null;
    recordedAt: string | null;
    proof: string[];
  }[];
};

/** "Am I affected?" — level-4 report for one organization (raw data included). */
export type AffectedReport = {
  organization: { id: number; name: string; department: string | null; region: "Nouvelle-Aquitaine" };
  scope: "nouvelle-aquitaine";
  statements: Array<{
    id: string;
    category: "identity" | "location" | "activity" | "incident" | "claim";
    label: string;
    value: string;
    observedAt: string | null;
    evidence: {
      kind: "registry" | "observation" | "claim";
      label: string;
      reference: string;
      url: string | null;
      status: "official-record" | "reported" | "unverified-claim";
    };
    /** Verbatim source payload, present on observation statements. */
    raw?: {
      title: string | null;
      summary: string | null;
      sourceUrl: string | null;
      evidence: Record<string, unknown> | null;
    };
  }>;
  summary: { statements: number; withEvidence: number; sources: number };
  limitations: string[];
};

/** One auditable entry: every journal kind, with its proof (raw payload). */
export type JournalDecision = {
  id: number;
  /** Exact journal kind: review.decided, org.created, org.changed, alert.changed… */
  kind: string;
  sujet: string;
  /** Raw author from the journal: `humain:email`, `moteur:triage`… */
  acteur: string;
  /** Recording timestamp (recorded_at), ISO or PostgreSQL text. */
  horodatage: string;
  decision: "accepter" | "refuser" | "creer" | null;
  /** Claim hint, or the subject when there is none. */
  indice: string | null;
  raison: string | null;
  /** Human-readable summary written at the time of the fact. */
  resume: string | null;
  /** Raw payload: the evidence and context of the entry. */
  preuve: Record<string, unknown>;
};

export type JournalReviewParams = {
  /** Nom historique de la taille de page, encore accepté par l'API. */
  limite?: number;
  /** Taille de page demandée (plafonnée à 100 par l'API). */
  limit?: number;
  /** Curseur : id de la dernière ligne de la page précédente. */
  avant?: number | null;
  /** Décalage, pour ouvrir directement une page précise. */
  offset?: number;
  /** "all" (default), "review", "publication", "correction" or an exact kind. */
  kind?: string;
  actor?: string;
  q?: string;
  du?: string;
  au?: string;
};

export type JournalReviewResponse = {
  rows: JournalDecision[];
  /** Nombre total d'entrées correspondant aux filtres, toutes pages confondues. */
  total: number;
  limite: number;
  offset: number;
  /** Next-page cursor; null = last page. */
  avant: number | null;
};

export type ReviewAction = "promote" | "reject" | "review" | "undo";

export type ReviewOutcome = {
  action: ReviewAction;
  requested: number;
  changed: number;
  promoted: number;
  alerts: number;
  skipped: Array<{ id: number; reason: string }>;
};

/** Ligne de décomposition de la couverture : vus / total, taux en pourcentage. */
export type CouvertureLigne = { vus: number; total: number; taux: number };

/** Réponse de GET /api/couverture : mesure publiée, jamais recalculée côté client. */
export type CouvertureResponse = {
  dateCalcul: string;
  hashCorpus: string;
  fenetre: { debut: string; fin: string };
  global: CouvertureLigne;
  parMotif: Array<{ motif: string; incidents: number; part: number }>;
  parDepartement: Array<CouvertureLigne & { departement: string }>;
  parType: Array<CouvertureLigne & { type: string }>;
  /** Vrai quand le hash servi diverge de la référence : chiffre non publiable. */
  stale: boolean;
};
/** Query string shared by the JSON journal and its CSV export. */
function journalQuery(params: JournalReviewParams, withPagination = true): string {
  const qs = new URLSearchParams();
  const taille = params.limit ?? params.limite;
  if (withPagination && taille !== undefined) qs.set("limit", String(taille));
  if (withPagination && params.offset !== undefined) qs.set("offset", String(params.offset));
  if (withPagination && params.avant !== undefined && params.avant !== null) qs.set("avant", String(params.avant));
  if (params.kind && params.kind !== "all") qs.set("kind", params.kind);
  if (params.actor) qs.set("acteur", params.actor);
  if (params.q) qs.set("q", params.q);
  if (params.du) qs.set("du", params.du);
  if (params.au) qs.set("au", params.au);
  return qs.toString();
}

/** Response of GET /api/actor-attributions — counts with confidence. */
export type ActorAttributionsResponse = {
  total: number;
  byLevel: { high: number; medium: number; low: number };
  byMethod: Record<string, number>;
  averageConfidence: number;
  attributions: Array<{
    actor: string;
    groupSlug: string;
    groupName: string;
    confidence: number;
    level: string;
    method: string;
    sources: number;
    claims: number;
  }>;
};

/** Nom annoncé par le dernier export CSV du registre des traitements. */
let registreTraitementsNomFichier: string | null = null;

/** Le Blob seul ne porte pas d'en-têtes : l'UI lit ce nom après l'export. */
export function registreTraitementsExportFilename(): string | null {
  return registreTraitementsNomFichier;
}

/** Nom de fichier d'un Content-Disposition, sans jamais accepter de chemin. */
function nomFichierDisposition(header: string | null): string | null {
  if (!header) return null;
  const brut = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(header)?.[1]
    ?? /filename\s*=\s*(?:"([^"]+)"|([^;\s]+))/i.exec(header)?.slice(1).find((part) => part !== undefined);
  if (!brut) return null;
  try {
    const nom = decodeURIComponent(brut).split(/[\\/]/).pop();
    return nom && /^[\w.-]+$/.test(nom) ? nom : null;
  } catch {
    return null;
  }
}

/** Une liste de veille telle que renvoyée par GET /watchlists (backend). */
export type WatchlistSummary = {
  id: number;
  slug: string;
  name: string;
  description: string | null;
  itemCount: number;
  createdAt: string;
};

/** Un élément de liste : org (orgId + ref figée) ou libellé libre. */
export type WatchlistItem = {
  id: number;
  kind: string;
  ref: string;
  orgId: number | null;
  createdAt: string;
};

/** Le détail d'une liste : le résumé plus ses éléments. */
export type WatchlistDetail = WatchlistSummary & { items: WatchlistItem[] };

export const api = {
  login: (email: string, password: string) => postJson<LoginResponse>("/auth/login", { email, password }),
  /** Relance manuelle d'une collecte : le serveur répond avant la fin du run. */
  collecte: (sourceId: string) => post<{ id: string; lancee: true }>(`/sources/${encodeURIComponent(sourceId)}/collecte`),
  logout: () => post<{ ok: boolean }>("/auth/logout"),
  orgs: (asOf?: string) => get<Org[]>(asOf ? `/orgs?asOf=${encodeURIComponent(asOf)}` : "/orgs"),
  /** Compteur de la carte d'accueil : passe par le cache hors ligne comme les autres lectures. */
  orgsLiees: (signal?: AbortSignal) => get<OrgsLiees>("/orgs/liees", signal),
  orgsLieesHistorique: (jours = 30, signal?: AbortSignal) => get<{ points?: HistoriquePoint[] }>(`/orgs/liees/historique?jours=${jours}`, signal),
  /** Listes de veille déclarées (GET /watchlists). */
  watchlists: (signal?: AbortSignal) => get<{ watchlists: WatchlistSummary[] }>("/watchlists", signal),
  /** Détail d'une liste par son slug (GET /watchlists/:slug). */
  watchlist: (slug: string, signal?: AbortSignal) =>
    get<WatchlistDetail>(`/watchlists/${encodeURIComponent(slug)}`, signal),
  naOverview: () => get<NaOverview>("/na/overview"),
  naEvents: (dept: string) => get<NaFil>(`/na/events?dept=${encodeURIComponent(dept)}`),
  dossier: () => get<{ etat: Record<string, unknown>; dossier: { genere: string; sections: { cle: string; titre: string; points: string[] }[] } }>("/dossier"),
  reviewQueue: (params: { status?: string; bucket?: string; source?: string; groupe?: string; q?: string; page?: number; limit?: number } = {}, signal?: AbortSignal) => {
    const qs = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null && value !== "") qs.set(key, String(value));
    }
    const suffix = qs.toString();
    return get<ReviewQueueResponse>(`/quarantine/queue${suffix ? `?${suffix}` : ""}`, signal);
  },
  reviewAction: (ids: number[], action: ReviewAction, reason?: string) =>
    postJson<ReviewOutcome>("/quarantine/review", { ids, action, reason: reason ?? "" }),
  /** Verbatim quarantine payload, fetched on demand by the review screen. */
  quarantineRaw: (id: number, signal?: AbortSignal) => get<QuarantineRaw>(`/quarantine/${encodeURIComponent(String(id))}/raw`, signal),
  /**
   * Crée une organisation depuis un indice de revendication (route réelle du
   * serveur). Utilisé par « Créer l'organisation » avant la décision de file.
   */
  orgFromHint: (input: { nom: string; domaine?: string | null; ville?: string | null; source: string; preuve: string }) =>
    postJson<{ org: { id: number; name: string }; created: boolean; matchedBy: string | null }>("/orgs/from-hint", input),
  /** Append-only chain of custody for one event; no event free text. */
  custody: (subject: string, signal?: AbortSignal) =>
    get<CustodyChain>(`/custody?subject=${encodeURIComponent(subject)}`, signal),
  /** Auditable journal — every decision kind, filtered, cursor-paginated. */
  journalReview: (params: JournalReviewParams = {}, signal?: AbortSignal) => {
    return get<JournalReviewResponse>(`/journal/review?${journalQuery(params)}`, signal);
  },
  /**
   * CSV of the very same filtered list. The token cannot be sent through a
   * plain link (the export is admin-only), so we fetch a Blob and let the
   * browser download it with the filename from Content-Disposition.
   */
  journalExport: async (params: JournalReviewParams = {}, signal?: AbortSignal): Promise<Blob> => {
    const { blob } = await fetchBlob(`/journal/review/export.csv?${journalQuery(params, false)}`, signal);
    return blob;
  },
  /**
   * Registre des traitements : export public, le nom du CSV vient du serveur.
   */
  registreTraitementsExport: async (signal?: AbortSignal): Promise<Blob> => {
    const { blob, headers } = await fetchBlob("/registre-traitements/export.csv", signal);
    registreTraitementsNomFichier = nomFichierDisposition(headers.get("content-disposition"));
    return blob;
  },
  directory: (params: DirectoryQuery = {}, signal?: AbortSignal) => {
    const qs = new URLSearchParams();
    if (params.q) qs.set("q", params.q);
    if (params.kind) qs.set("kind", params.kind);
    if (params.sector) qs.set("sector", params.sector);
    if (params.dept) qs.set("dept", params.dept);
    if (params.withEvents) qs.set("withEvents", "1");
    if (params.withoutEvents) qs.set("withoutEvents", "1");
    if (params.sort) qs.set("sort", params.sort);
    if (params.dir) qs.set("dir", params.dir);
    if (params.page) qs.set("page", String(params.page));
    if (params.limit) qs.set("limit", String(params.limit));
    const suffix = qs.toString();
    return get<DirectoryResponse>(`/directory${suffix ? `?${suffix}` : ""}`, signal);
  },
  orgDetail: (id: number) => get<OrgDetail>(`/orgs/${id}`),
  /** Ten-page PDF for one organisation; the browser downloads the returned blob. */
  orgReportPdf: async (orgId: number, signal?: AbortSignal): Promise<Blob> => {
    const { blob } = await fetchBlob(`/orgs/${orgId}/report.pdf`, signal);
    return blob;
  },
  rectificationsOrg: (orgId: number) => get<RectificationsOrg>(`/orgs/${orgId}/rectifications`),
  demanderRectification: (body: DemandeRectification) => postJson<AccuseRectification>("/rectifications", body),
  search: (q: string, signal?: AbortSignal) => get<SearchResponse>(`/search?q=${encodeURIComponent(q)}`, signal),
  events: (
    limit = 100,
    order: "regional" | "recent" = "regional",
    portee: "region" | "toutes" | "vulnerabilites" = "region",
    signal?: AbortSignal,
  ) => get<Event[]>(`/events?limit=${limit}&order=${order}&portee=${portee}`, signal),
  /** Map timeline: monthly counts, then one page of points for a month. */
  mapTimelineBuckets: (months = 12, signal?: AbortSignal) =>
    get<MapTimelineBuckets>(`/map/timeline/buckets?months=${months}`, signal),
  mapTimelineEvents: (bucket: string, limit = 1000, signal?: AbortSignal) =>
    get<MapTimelineEvents>(`/map/timeline/events?bucket=${encodeURIComponent(bucket)}&limit=${limit}`, signal),
  /** Écran d'accueil : compteurs 24 h / 7 j et fil filtrable, en un appel. */
  today: (params: { family?: string | null; dept?: string | null } = {}, signal?: AbortSignal) => {
    const qs = new URLSearchParams();
    if (params.family) qs.set("family", params.family);
    if (params.dept) qs.set("dept", params.dept);
    const suffix = qs.toString();
    return get<TodayResponse>(`/today${suffix ? `?${suffix}` : ""}`, signal);
  },
  graph: (days = 90) => get<Graph>(`/graph?days=${days}`),
  /** Graphe temporel : période de validité des entités et des relations. */
  graphTemporal: () => get<Graph>("/graph/temporal"),
  sources: () => get<Source[]>("/sources"),
  /** Tableau de bord des sources : états, rendements, évolution et collecte en direct. */
  sourcesDashboard: (signal?: AbortSignal) => get<SourcesDashboard>("/sources/dashboard", signal),
  statsDepartements: (signal?: AbortSignal) => get<StatsDepartements>("/today/departements", signal),
  /** Écran Corpus : volumes, couverture des domaines et croissance. */
  corpusStats: (signal?: AbortSignal) => get<CorpusStats>("/corpus/stats", signal),
  /** Actor labels attributed to tracked groups, with confidence. */
  actorAttributions: (signal?: AbortSignal) => get<ActorAttributionsResponse>("/actor-attributions", signal),
  stats: () => get<Stats>("/stats"),
  /** Couverture mesurée : une seule lecture, identique d'un appel à l'autre. */
  couverture: (signal?: AbortSignal) => get<CouvertureResponse>("/couverture", signal),
  healthDetail: () => get<HealthDetail>("/health/detail"),
  /** Page du tableau des sources : le navigateur ne reçoit jamais la flotte. */
  healthSources: (params: HealthSourcesQuery = {}, signal?: AbortSignal) => {
    const qs = new URLSearchParams();
    if (params.family) qs.set("family", params.family);
    if (params.status) qs.set("status", params.status);
    if (params.q) qs.set("q", params.q);
    if (params.page) qs.set("page", String(params.page));
    if (params.pageSize) qs.set("pageSize", String(params.pageSize));
    if (params.sort) qs.set("sort", params.sort);
    if (params.dir) qs.set("dir", params.dir);
    const suffix = qs.toString();
    return get<HealthSources>(`/health/sources${suffix ? `?${suffix}` : ""}`, signal);
  },
  healthCauses: () => get<HealthCauses>("/health/causes"),
  health: () => get<Health>("/health"),
  flows: (days = 30, limit = 300, mode = "arcs") => get<Flows>(`/flows?days=${days}&limit=${limit}&mode=${mode}`),
  collecteMetrics: (limit = 20, signal?: AbortSignal) =>
    get<CollecteMetrics>(`/collecte/metrics?limit=${limit}`, signal),
  alerts: (params: AlertQuery = {}, signal?: AbortSignal) => {
    const qs = new URLSearchParams();
    if (params.status) qs.set("status", params.status);
    if (params.severity) qs.set("severity", String(params.severity));
    qs.set("limit", String(params.limit ?? 500));
    return get<Alert[]>(`/alerts?${qs.toString()}`, signal);
  },
  alertStats: (signal?: AbortSignal) => get<AlertStatRow[]>("/alerts/stats", signal),
  alertDetail: <T>(id: number, signal?: AbortSignal) => get<T>(`/alerts/${id}`, signal),
  /** Legacy review queue read, still used by the Review screen. */
  legacyReviewQueue: <T>(params: { limit?: number; page?: number; bucket?: string; q?: string } = {}) => {
    const qs = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== "") qs.set(key, String(value));
    }
    const suffix = qs.toString();
    return get<T>(`/review/queue${suffix ? `?${suffix}` : ""}`);
  },
  ackAlert: (id: number) => post<{ ok: boolean }>(`/alerts/${id}/ack`),
  resolveAlert: (id: number) => post<{ ok: boolean }>(`/alerts/${id}/resolve`),
  enrichIndicator: (id: number) => get<IndicatorEnrichment>(`/enrich/indicator/${id}`),
  enrichEvent: (id: number) => get<EventEnrichment>(`/enrich/events/${id}`),
  /** Compteurs de preuve WARC vérifiée ; aucun corps d'archive n'est exposé. */
  warcProofs: (signal?: AbortSignal) => get<WarcProofStats>("/warc/proofs", signal),
};

/** Public evidence-first report for one organization (name, id or domain). */
export function getAffected(q: string, signal?: AbortSignal): Promise<AffectedReport> {
  return get<AffectedReport>(`/affected?q=${encodeURIComponent(q)}`, signal);
}

/** Signaux numériques publics d'une organisation (miroir de `RiskSignals` côté API). */
export type OrgRiskSignals = {
  ambientEvents: number;
  ambientSources: number;
  maxSeverity: number;
  lastObservedDaysAgo: number | null;
  hasPublicDomain: 0 | 1;
  isServices: 0 | 1;
  isCommerce: 0 | 1;
  isConstruction: 0 | 1;
  isSante: 0 | 1;
  isIndustrie: 0 | 1;
};

/** Réponse de `GET /api/risk/organisations/:id` : score publié par le backend, jamais recalculé ici. */
export type OrgRisk = {
  orgId: number;
  /** Indice 0–100 (0 = base de population, 100 = référence d'incident observé). */
  score: number;
  /** Probabilité estimée d'incident observé, entre 0 et 1. */
  probability: number;
  signals: OrgRiskSignals;
  model: { generatedAt: string; auc: number };
};

/**
 * Score de risque d'une organisation, calculé côté serveur.
 * Un 404 signifie « pas de score » (organisation hors périmètre du modèle),
 * pas une erreur de chargement : l'appelant doit l'afficher en état vide.
 */
export function getOrgRisk(id: number, signal?: AbortSignal): Promise<OrgRisk> {
  return get<OrgRisk>(`/risk/organisations/${id}`, signal);
}

export type PressOnlySummary = {
  scope: "Nouvelle-Aquitaine";
  definition: "rapporte";
  corpusTotal: number;
  count: number;
  withGreySource: number;
  byDepartment: { department: string; count: number }[];
  byPublisherKind: { press: number; grey: number };
  incidents: {
    id: string;
    department: string;
    publicationDate: string | null;
    publisherKind: "press" | "grey" | "official" | "unknown";
    incidentType: string | null;
  }[];
};

export type UnconfirmedClaimsSummary = {
  scope: "Nouvelle-Aquitaine";
  definition: "declare";
  corpusTotal: number;
  count: number;
  withGreySource: number;
  byDepartment: { department: string; count: number }[];
  byPublisherKind: { press: number; grey: number; unknown: number };
  incidents: {
    id: string;
    department: string;
    publicationDate: string | null;
    publisherKind: "press" | "grey" | "official" | "unknown";
    incidentType: string | null;
  }[];
};

export type ConfirmedIncidentsSummary = {
  scope: "Nouvelle-Aquitaine";
  definition: "etabli";
  corpusTotal: number;
  count: number;
  withGreySource: number;
  byDepartment: { department: string; count: number }[];
  byPublisherKind: { press: number; grey: number; official: number; unknown: number };
  incidents: {
    id: string;
    department: string;
    publicationDate: string | null;
    publisherKind: "press" | "grey" | "official" | "unknown";
    incidentType: string | null;
  }[];
};

type JournalReviewResponseRaw = {
  rows: JournalDecision[];
  limite: number;
  /** Next-page cursor; null = last page. */
  avant: number | null;
};

export type RansomwareGroupsResponse = {
  trackedGroups: number;
  groupsWithNaVictims: number;
  groups: Array<{
    name: string;
    slug: string;
    claims: number;
    naVictims: number;
    victims: Array<{
      orgId: number;
      orgName: string;
      department: string | null;
      source: string;
      sourceUrl: string | null;
      claimedAt: string | null;
      matchType: string;
    }>;
  }>;
};


