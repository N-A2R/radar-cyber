/**
 * État de l'application dans l'URL — liens profonds partageables.
 *
 * Quatre destinations : Carte, Action, Sources, Journal. Les anciennes vues
 * restent partageables : `#/couverture`, `#/review` ou `#/health` sont lus
 * puis réécrits vers la destination et le panneau/onglet qui les contient,
 * sans perdre leurs filtres.
 *
 * Format : `#/<destination>?<paramètres>`. Le hash plutôt que la pathname :
 * aucun serveur à configurer, aucun risque de 404 au rechargement, et le dépôt
 * n'embarque pas de routeur pour si peu.
 *
 * Fonctions pures : testables sans navigateur.
 */

export const VIEWS = ["map", "action", "sources", "journal"] as const;
export type ViewId = (typeof VIEWS)[number];

/** Panneaux de la Carte : un lien direct ouvre le bon panneau. */
export const MAP_PANELS = ["carte", "couverture", "regional", "affected", "graph", "directory", "attributions"] as const;
export type MapPanel = (typeof MAP_PANELS)[number];
export const DEFAULT_MAP_PANEL: MapPanel = "carte";

/** Onglets de la destination Action. */
export const ACTION_TABS = ["alerts", "review"] as const;
export type ActionTab = (typeof ACTION_TABS)[number];
export const DEFAULT_ACTION_TAB: ActionTab = "alerts";

/** Onglets de la destination Sources. */
export const SOURCES_TABS = ["registre", "indicateurs", "sante", "corpus"] as const;
export type SourcesTab = (typeof SOURCES_TABS)[number];
export const DEFAULT_SOURCES_TAB: SourcesTab = "registre";

/** Onglets de la destination Journal. */
export const JOURNAL_TABS = ["journal", "dossier"] as const;
export type JournalTab = (typeof JOURNAL_TABS)[number];
export const DEFAULT_JOURNAL_TAB: JournalTab = "journal";

/** Filtres de la file de revue, portés par l'URL (`#/action?bucket=…&q=…`). */
export const REVUE_BUCKETS = ["chaud", "tiede", "froid"] as const;
export type RevueBucket = (typeof REVUE_BUCKETS)[number];
export type ReviewUrlState = { bucket: RevueBucket | ""; q: string };
export const DEFAULT_REVIEW: ReviewUrlState = { bucket: "", q: "" };

function isRevueBucket(value: string | null): value is RevueBucket {
	return value !== null && (REVUE_BUCKETS as readonly string[]).includes(value);
}

function oneOf<T extends string>(values: readonly T[], value: string | null, fallback: T): T {
	return value !== null && (values as readonly string[]).includes(value) ? value as T : fallback;
}

/** Filtres hérités du feuil « Aujourd'hui », conservés pour les liens anciens. */
export type TodayUrlState = { family: string | null; dept: string | null };
export type DirectoryUrlState = {
	q: string;
	kind: string | null;
	sector: string | null;
	dept: string | null;
	withEvents: boolean;
	/** Les organisations jamais vues : le trou, pas le bruit. */
	withoutEvents: boolean;
	/** Seuil d'effectif (borne basse SIRENE) : 50 pour « NA 50+ », null sinon. */
	effectifMin: number | null;
	sort: string;
	dir: "asc" | "desc";
	page: number;
	size: number;
};

export type AppUrlState = {
	view: ViewId;
	/** Panneau ouvert dans la Carte. */
	mapPanel: MapPanel;
	/** Onglet ouvert dans Action. */
	actionTab: ActionTab;
	/** Onglet ouvert dans Sources. */
	sourcesTab: SourcesTab;
	/** Onglet ouvert dans Journal. */
	journalTab: JournalTab;
	directory: DirectoryUrlState;
	/** Fiche organisation ouverte, pour un lien direct. */
	org: number | null;
	/** Événement ouvert dans l'inspecteur, pour un lien direct. */
	event: string | null;
	/** Filtres de l'ancien écran d'accueil (`family`, `dept`). */
	today: TodayUrlState;
	/** Département sélectionné dans le panneau régional. */
	naDept: string | null;
	/** Filtres de la file de revue (`bucket`, `q`). */
	review: ReviewUrlState;
};
export const DEFAULT_TODAY: TodayUrlState = { family: null, dept: null };

export const DEFAULT_DIRECTORY: DirectoryUrlState = {
	q: "",
	kind: null,
	sector: null,
	dept: null,
	withEvents: false,
	withoutEvents: false,
	effectifMin: null,
	// Tri par défaut : les organisations touchées d'abord. C'est un poste de
	// veille, pas un annuaire alphabétique.
	sort: "eventCount",
	dir: "desc",
	page: 0,
	size: 50,
};

export const DEFAULT_STATE: AppUrlState = {
	// La Carte est l'accueil : c'est la vue qui ouvre le poste de veille.
	view: "map",
	mapPanel: DEFAULT_MAP_PANEL,
	actionTab: DEFAULT_ACTION_TAB,
	sourcesTab: DEFAULT_SOURCES_TAB,
	journalTab: DEFAULT_JOURNAL_TAB,
	directory: DEFAULT_DIRECTORY,
	today: DEFAULT_TODAY,
	review: DEFAULT_REVIEW,
	org: null,
	event: null,
	naDept: null,
};

const SIZES = [25, 50, 100, 200];

function isView(value: string | null): value is ViewId {
	return value !== null && (VIEWS as readonly string[]).includes(value);
}

type LegacyRoute = {
	view: ViewId;
	mapPanel?: MapPanel;
	actionTab?: ActionTab;
	sourcesTab?: SourcesTab;
	journalTab?: JournalTab;
};

/**
 * Anciens noms encore partageables. Chaque alias précise la destination et
 * le panneau/onglet qui contient désormais l'ancien écran.
 */
const LEGACY_ROUTES: Record<string, LegacyRoute> = {
	today: { view: "map", mapPanel: "carte" },
	aujourdhui: { view: "map", mapPanel: "carte" },
	coverage: { view: "map", mapPanel: "couverture" },
	couverture: { view: "map", mapPanel: "couverture" },
	na: { view: "map", mapPanel: "regional" },
	affected: { view: "map", mapPanel: "affected" },
	graph: { view: "map", mapPanel: "graph" },
	directory: { view: "map", mapPanel: "directory" },
	attributions: { view: "map", mapPanel: "attributions" },
	review: { view: "action", actionTab: "review" },
	alerts: { view: "action", actionTab: "alerts" },
	"sources-dashboard": { view: "sources", sourcesTab: "indicateurs" },
	health: { view: "sources", sourcesTab: "sante" },
	corpus: { view: "sources", sourcesTab: "corpus" },
	dossier: { view: "journal", journalTab: "dossier" },
};

/**
 * Slices inactives : la destination ouverte garde ses clés legacy
 * (`panel`, `tab`, `q`, `bucket`, `dept`…), les autres slices sont
 * sérialisées sous des préfixes distincts (`mp`, `at`, `st`, `jt` pour les
 * panneaux/onglets, `d…` pour le directory, `r…` pour la revue). Sans cela,
 * naviguer puis recharger perdait panneaux, onglets et filtres des vues
 * quittées. Valeurs par défaut omises, comme pour la vue active.
 */
function parseDirectory(params: URLSearchParams, prefix: string): DirectoryUrlState {
	const get = (key: string): string | null => params.get(`${prefix}${key}`);
	const dept = get("dept");
	const sort = get("sort") ?? "";
	const min = Number(get("min"));
	const page = Number(get("page"));
	const size = Number(get("size"));
	return {
		q: get("q") ?? "",
		kind: get("kind") || null,
		sector: get("sector") || null,
		dept: dept && /^[0-9ABab]{2,3}$/.test(dept) ? dept : null,
		withEvents: get("events") === "1",
		withoutEvents: get("sans") === "1",
		effectifMin: Number.isSafeInteger(min) && min > 0 && min <= 100000 ? min : null,
		sort: ["name", "eventCount", "city", "dept", "exposureScore", "relevance"].includes(sort)
			? sort
			: DEFAULT_DIRECTORY.sort,
		dir: params.has(`${prefix}dir`)
			? (get("dir") === "asc" ? "asc" : "desc")
			: DEFAULT_DIRECTORY.dir,
		page: Number.isInteger(page) && page > 0 ? Math.min(1000, page) : 0,
		size: SIZES.includes(size) ? size : DEFAULT_DIRECTORY.size,
	};
}

function parseReview(params: URLSearchParams, prefix: string): ReviewUrlState {
	const bucket = params.get(`${prefix}bucket`);
	return {
		bucket: isRevueBucket(bucket) ? bucket : "",
		q: params.get(`${prefix}q`) ?? "",
	};
}

export function parseHash(hash: string): AppUrlState {
	const clean = hash.replace(/^#\/?/, "");
	// Seul le premier `?` sépare chemin et query : un `?` littéral dans une
	// valeur (`?q=a?b`) ne doit pas tronquer la recherche.
	const sep = clean.indexOf("?");
	const path = sep >= 0 ? clean.slice(0, sep) : clean;
	const search = sep >= 0 ? clean.slice(sep + 1) : "";
	const params = new URLSearchParams(search);
	// `#/sources` et `#/journal` sont des destinations : leur `?tab=` fait foi.
	// Propriété propre uniquement : `#/toString` ou `#/constructor` héritées de
	// Object.prototype ne sont pas des routes.
	const legacy = isView(path) || !Object.prototype.hasOwnProperty.call(LEGACY_ROUTES, path)
		? undefined
		: LEGACY_ROUTES[path];
	const view: ViewId = legacy ? legacy.view : (isView(path) ? path : DEFAULT_STATE.view);

	// `panel`/`tab` ne font foi que dans la destination ouverte ; pour les
	// slices inactives, `mp`/`at`/`st`/`jt`. Une route legacy fixe son
	// panneau/onglet et ignore `panel`/`tab`, comme avant.
	const mapPanel: MapPanel = legacy?.mapPanel
		?? (view === "map" && !legacy
			? oneOf(MAP_PANELS, params.get("panel"), DEFAULT_MAP_PANEL)
			: oneOf(MAP_PANELS, params.get("mp"), DEFAULT_MAP_PANEL));
	const actionTab: ActionTab = legacy?.actionTab
		?? (view === "action" && !legacy
			? oneOf(ACTION_TABS, params.get("tab"), DEFAULT_ACTION_TAB)
			: oneOf(ACTION_TABS, params.get("at"), DEFAULT_ACTION_TAB));
	const sourcesTab: SourcesTab = legacy?.sourcesTab
		?? (view === "sources" && !legacy
			? oneOf(SOURCES_TABS, params.get("tab"), DEFAULT_SOURCES_TAB)
			: oneOf(SOURCES_TABS, params.get("st"), DEFAULT_SOURCES_TAB));
	const journalTab: JournalTab = legacy?.journalTab
		?? (view === "journal" && !legacy
			? oneOf(JOURNAL_TABS, params.get("tab"), DEFAULT_JOURNAL_TAB)
			: oneOf(JOURNAL_TABS, params.get("jt"), DEFAULT_JOURNAL_TAB));

	const org = Number(params.get("org"));
	const event = params.get("event");
	// `todayDept` ne sert que quand le `dept` du directory et celui du fil
	// divergent (voir toHash) : sinon les deux lisent le même `dept`.
	const dept = params.get("todayDept") ?? params.get("dept");
	const family = params.get("family");
	const naDept = params.get("naDept");

	return {
		view,
		mapPanel,
		actionTab,
		sourcesTab,
		journalTab,
		today: {
			family: family && /^[A-Za-z0-9_-]{1,64}$/.test(family) ? family : null,
			dept: dept && /^[0-9ABab]{2,3}$/.test(dept) ? dept : null,
		},
		// `q`/`dept` appartiennent à la slice active ; les inactives
		// (`dq…`, `rq…`) ne se mélangent plus entre directory et revue.
		review: parseReview(params, view === "action" ? "" : "r"),
		org: Number.isInteger(org) && org > 0 ? org : null,
		event: event && /^[A-Za-z0-9_-]{1,64}$/.test(event) ? event : null,
		naDept: naDept && /^[0-9]{2}$/.test(naDept) ? naDept : null,
		directory: parseDirectory(params, view === "map" ? "" : "d"),
	};
}

function serializeReview(params: URLSearchParams, review: ReviewUrlState, prefix: string): void {
	if (review.bucket) params.set(`${prefix}bucket`, review.bucket);
	if (review.q) params.set(`${prefix}q`, review.q);
}

function serializeDirectory(
	params: URLSearchParams,
	d: DirectoryUrlState,
	prefix: string,
): void {
	if (d.q) params.set(`${prefix}q`, d.q);
	if (d.kind) params.set(`${prefix}kind`, d.kind);
	if (d.sector) params.set(`${prefix}sector`, d.sector);
	if (d.dept) params.set(`${prefix}dept`, d.dept);
	if (d.withEvents) params.set(`${prefix}events`, "1");
	if (d.withoutEvents) params.set(`${prefix}sans`, "1");
	if (d.effectifMin !== null) params.set(`${prefix}min`, String(d.effectifMin));
	if (d.sort && d.sort !== DEFAULT_DIRECTORY.sort) params.set(`${prefix}sort`, d.sort);
	if (d.dir !== DEFAULT_DIRECTORY.dir) params.set(`${prefix}dir`, d.dir);
	if (d.page > 0) params.set(`${prefix}page`, String(d.page));
	if (d.size !== DEFAULT_DIRECTORY.size) params.set(`${prefix}size`, String(d.size));
}

/**
 * Sérialise en omettant les valeurs par défaut : une URL courte se partage.
 * Les slices inactives non-défaut partent sous préfixes distincts
 * (`mp`/`at`/`st`/`jt`, `d…`, `r…`) ; la vue active garde ses clés legacy,
 * donc une URL qui ne porte que la vue ouverte est inchangée.
 */
export function toHash(state: AppUrlState): string {
	const params = new URLSearchParams();
	if (state.view === "map") {
		if (state.mapPanel !== DEFAULT_MAP_PANEL) params.set("panel", state.mapPanel);
		if (state.today.family) params.set("family", state.today.family);
		serializeDirectory(params, state.directory, "");
		// `dept` seul porte le directory ; le filtre hérité n'y recopie son
		// `dept` que s'ils sont égaux. S'ils divergent, `todayDept` évite perte
		// et résurrection du filtre nettoyé.
		if (state.today.dept && state.today.dept !== state.directory.dept) {
			params.set("todayDept", state.today.dept);
		}
	} else {
		// Carte inactive : `dept` legacy reste libre pour le filtre hérité
		// « Aujourd'hui », le directory part en `d…`.
		if (state.mapPanel !== DEFAULT_MAP_PANEL) params.set("mp", state.mapPanel);
		if (state.today.family) params.set("family", state.today.family);
		if (state.today.dept) params.set("dept", state.today.dept);
		serializeDirectory(params, state.directory, "d");
	}
	if (state.view === "action") {
		if (state.actionTab !== DEFAULT_ACTION_TAB) params.set("tab", state.actionTab);
		serializeReview(params, state.review, "");
	} else {
		if (state.actionTab !== DEFAULT_ACTION_TAB) params.set("at", state.actionTab);
		serializeReview(params, state.review, "r");
	}
	if (state.view === "sources") {
		if (state.sourcesTab !== DEFAULT_SOURCES_TAB) params.set("tab", state.sourcesTab);
	} else if (state.sourcesTab !== DEFAULT_SOURCES_TAB) {
		params.set("st", state.sourcesTab);
	}
	if (state.view === "journal") {
		if (state.journalTab !== DEFAULT_JOURNAL_TAB) params.set("tab", state.journalTab);
	} else if (state.journalTab !== DEFAULT_JOURNAL_TAB) {
		params.set("jt", state.journalTab);
	}
	if (state.org !== null) params.set("org", String(state.org));
	if (state.event) params.set("event", state.event);
	if (state.naDept) params.set("naDept", state.naDept);
	const search = params.toString();
	return `#/${state.view}${search ? `?${search}` : ""}`;
}

/** URL absolue à partager, indépendamment de l'endroit où l'on se trouve. */
export function shareableUrl(state: AppUrlState, origin: string, pathname = "/"): string {
	return `${origin}${pathname}${toHash(state)}`;
}
