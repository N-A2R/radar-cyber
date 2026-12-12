/**
 * Outils partagés des imports SIRENE (stock national).
 *
 * Le format v3 des fichiers SIRENE : séparateur virgule ou point-virgule selon
 * le fichier, champs cités quand ils portent le séparateur, booleans
 * true/false, états A/F, tranches d'effectifs NN/01..53.
 */
import { spawn } from "node:child_process";

export const DEPTS_NA: ReadonlySet<string> = new Set([
	"16", "17", "19", "23", "24", "33", "40", "47", "64", "79", "86", "87",
]);

/** Tranche SIRENE → borne basse de l'effectif salarié (NN = non renseigné). */
export const TRANCHE_EFFECTIF_MIN: Record<string, number> = {
	"01": 1, "02": 3, "03": 6, "11": 10, "12": 20, "21": 50, "22": 100,
	"31": 200, "32": 250, "41": 500, "42": 1000, "51": 2000, "52": 5000, "53": 10000,
};

/** Découpe une ligne SCSV en respectant les champs cités (guillemets INSEE). */
export function decouper(ligne: string): string[] {
	const champs: string[] = [];
	let courant = "";
	let cite = false;
	for (let i = 0; i < ligne.length; i++) {
		const c = ligne[i];
		if (cite) {
			if (c === '"') {
				if (ligne[i + 1] === '"') { courant += '"'; i++; }
				else cite = false;
			} else courant += c;
		} else if (c === '"') cite = true;
		else if (c === ";" || c === ",") { champs.push(courant); courant = ""; }
		else courant += c;
	}
	champs.push(courant);
	return champs;
}

/**
 * Lit un CSV depuis un zip, ligne à ligne, sans rien extraire sur disque.
 * Le séparateur est détecté sur l'en-tête (point-virgule dans le géoloc,
 * virgule dans les stocks). Colonnes demandées par leur nom en minuscules.
 */
export async function lireCsv(
	zip: string,
	attendus: readonly string[],
	parLigne: (champs: Record<string, string>) => void,
): Promise<{ lignes: number }> {
	const enfant = spawn("unzip", ["-p", zip], { stdio: ["ignore", "pipe", "inherit"] });
	let reste = "";
	let entete: string[] | null = null;
	let indices: (number | null)[] | null = null;
	let lignes = 0;
	let rescan = "";

	const traiter = (ligne: string): void => {
		if (ligne.length === 0) return;
		if (ligne.startsWith("#") && entete === null) return;
		if (entete === null) {
			entete = decouper(ligne).map((h) => h.trim().toLowerCase());
			const manquants = attendus.filter((a) => !entete!.includes(a));
			if (manquants.length > 0) {
				throw new Error(`colonnes absentes dans ${zip} : ${manquants.join(", ")}`);
			}
			indices = attendus.map((a) => entete!.indexOf(a));
			return;
		}
		const champs = decouper(ligne);
		const objet: Record<string, string> = {};
		for (let i = 0; i < attendus.length; i++) {
			const idx = indices![i];
			objet[attendus[i]] = idx !== null && idx < champs.length ? champs[idx] : "";
		}
		lignes++;
		parLigne(objet);
		if (lignes % 2_000_000 === 0) console.log(`  ... ${lignes.toLocaleString("fr-FR")} lignes lues (${zip.split("/").pop()})`);
	};

	await new Promise<void>((resoudre, echouer) => {
		enfant.stdout.setEncoding("utf8");
		enfant.stdout.on("data", (morceau: string) => {
			rescan += morceau;
			let i;
			while ((i = rescan.indexOf("\n")) !== -1) {
				const ligne = rescan.slice(0, i).replace(/\r$/, "");
				rescan = rescan.slice(i + 1);
				try { traiter(ligne); }
				catch (e) { enfant.kill(); echouer(e); return; }
			}
		});
		enfant.on("error", echouer);
		enfant.on("close", (code) => {
			if (code !== 0) { echouer(new Error(`unzip a échoué (code ${code}) pour ${zip}`)); return; }
			if (rescan.trim().length > 0) traiter(rescan.trim());
			resoudre();
		});
	});
	return { lignes };
}

export function slugifier(nom: string, identifiant: string): string {
	return `${nom
		.normalize("NFD")
		.replace(/\p{Diacritic}/gu, "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 48)}-${identifiant}`;
}

/** Normalise un SIREN : 9 chiffres, séparateurs d'affichage retirés, sinon null. */
export function normaliserSiren(siren: string): string | null {
	const chiffres = siren.replace(/[\s.]/g, "");
	return /^\d{9}$/.test(chiffres) ? chiffres : null;
}

/**
 * Dédoublonne un lot par la clé fournie (première occurrence gardée).
 * Une clé null ne dédoublonne jamais : on ne peut pas prouver l'égalité
 * de deux lignes sans identifiant. Les doublons écartés sont comptés.
 */
export function dedouillerParCle<T>(
	items: readonly T[],
	cle: (item: T) => string | null,
): { uniques: T[]; doublons: number } {
	const vus = new Set<string>();
	const uniques: T[] = [];
	let doublons = 0;
	for (const item of items) {
		const k = cle(item);
		if (k !== null) {
			if (vus.has(k)) { doublons++; continue; }
			vus.add(k);
		}
		uniques.push(item);
	}
	return { uniques, doublons };
}

/** Dédoublonne un lot d'organisations par SIREN normalisé. */
export function dedouillerParSiren<T>(
	items: readonly T[],
	sirenDe: (item: T) => string | null | undefined,
): { uniques: T[]; doublons: number } {
	return dedouillerParCle(items, (item) => {
		const s = sirenDe(item);
		return s === null || s === undefined ? null : normaliserSiren(s);
	});
}

/** Réponse HTTP minimale que le retry borné sait lire (fetch réel ou doublure de test). */
export interface ReponseHttpBorne {
	status: number;
	ok: boolean;
	headers: { get(nom: string): string | null };
}

export interface OptionsRetryBorne {
	/** Nombre total de tentatives (1 = aucun retry). Défaut 5. */
	maxTentatives?: number;
	/** Premier délai de backoff, en ms. Défaut 500. */
	delaiBaseMs?: number;
	/** Plafond de tout délai, Retry-After compris, en ms. Défaut 30 000. */
	delaiMaxMs?: number;
	fetchImpl?: (url: string) => Promise<ReponseHttpBorne>;
	sleep?: (ms: number) => Promise<void>;
	maintenant?: () => number;
}

const sansEntetes = { get: (): string | null => null };

const sleepParDefaut = (ms: number): Promise<void> =>
	new Promise((r) => setTimeout(r, ms));

/**
 * Délai avant la prochaine tentative : `Retry-After` (secondes ou date HTTP)
 * plafonné s'il est présent, sinon backoff exponentiel plafonné.
 */
export function delaiRetryMs(
	headers: { get(nom: string): string | null },
	tentative: number,
	options: { delaiBaseMs?: number; delaiMaxMs?: number; maintenant?: () => number } = {},
): number {
	const plafond = options.delaiMaxMs ?? 30_000;
	const brut = headers.get("retry-after")?.trim();
	if (brut) {
		if (/^\d+$/.test(brut)) return Math.min(Number(brut) * 1000, plafond);
		const date = Date.parse(brut);
		if (!Number.isNaN(date)) {
			return Math.min(Math.max(date - (options.maintenant?.() ?? Date.now()), 0), plafond);
		}
	}
	const exponentiel = (options.delaiBaseMs ?? 500) * 2 ** Math.max(tentative - 1, 0);
	return Math.min(exponentiel, plafond);
}

/**
 * GET borné : 429, 5xx et erreurs réseau sont réessayés jusqu'à
 * `maxTentatives` tentatives au total, jamais en boucle infinie. Au-delà,
 * une erreur explicite est levée ; les autres statuts (dont les 4xx
 * définitifs) sont renvoyés tels quels à l'appelant.
 */
export async function fetchBorne<R extends ReponseHttpBorne>(
	url: string,
	options: OptionsRetryBorne = {},
): Promise<R> {
	const maxTentatives = Math.max(options.maxTentatives ?? 5, 1);
	const fetchImpl = options.fetchImpl ?? ((u: string) => fetch(u) as unknown as Promise<ReponseHttpBorne>);
	const sleep = options.sleep ?? sleepParDefaut;
	let derniereErreur: unknown = null;
	for (let tentative = 1; tentative <= maxTentatives; tentative++) {
		let res: R;
		try {
			res = (await fetchImpl(url)) as R;
		} catch (e) {
			derniereErreur = e;
			if (tentative >= maxTentatives) break;
			await sleep(delaiRetryMs(sansEntetes, tentative, options));
			continue;
		}
		const reessayable = res.status === 429 || res.status >= 500;
		if (!reessayable) return res;
		if (tentative >= maxTentatives) {
			throw new Error(`${url}: HTTP ${res.status} persistant après ${maxTentatives} tentatives`);
		}
		await sleep(delaiRetryMs(res.headers, tentative, options));
	}
	throw new Error(
		`${url}: échec réseau après ${maxTentatives} tentatives (${String(derniereErreur)})`,
		derniereErreur ? { cause: derniereErreur } : undefined,
	);
}
