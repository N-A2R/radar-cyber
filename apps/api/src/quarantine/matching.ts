/**
 * Rapprochement pur d'un indice (`org_hint`) à une organisation : normalisation
 * et scoring, sans aucun accès base. Les chargeurs et la promotion restent
 * dans `promote.ts` ; les symboles sont ré-exportés depuis là pour les
 * appelants historiques.
 */
import {
  domainAffinity,
  domainFromHint,
  memesDomaines,
  normalizeDomainValue,
  resoudreDomaine,
  type ResolutionDomaine,
} from "../match/domaine.js";
import { GENERIC_TOKENS } from "../match/normalisation.js";
import { normaliseSigle } from "../match/sigles.js";


/** Organisme tel que lu en base. */
export type OrgRow = {
  id: number;
  name: string;
  slug: string;
  kind: string;
  city: string | null;
  domain: string | null;
  website: string | null;
};

/** Organisme pré-normalisé pour le rapprochement. */
export type OrgIndexEntry = OrgRow & {
  nameNorm: string;
  domainNorm: string | null;
  websiteDomain: string | null;
  cityNorm: string | null;
  nameTokens: string[];
  /** Alias officiel exact qui a fait entrer l'organisation dans l'index. */
  aliasSigle?: string;
  /** Alias `org_alias.source='domain'` portés par l'organisation. */
  domainAliases?: string[];
};


/** Résultat d'un rapprochement : orgId + score de confiance [0,1]. */
export type OrgMatch = {
	orgId: number;
	confidence: number;
	/**
	 * Ce qui a porté la correspondance. Un domaine exact est une **clé**, pas
	 * une ressemblance : il ne demande aucun arbitrage. Un nom, si.
	 */
	via: "domain" | "name";
};

/** Seuil minimal pour considérer un indice comme une organisation. */
/** Seuil de rapprochement proposé à un humain (« ville + nom » vaut 0,6). */
export const MIN_CONFIDENCE = 0.5;


/** Supprime les accents et passe en minuscules. */
export function stripAccents(s: string): string {
  return s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
}

/** Normalise un nom : minuscules, sans accents, ponctuation remplacée par des espaces. */
export function normalizeName(s: string): string {
  return stripAccents(s).replace(/[^a-z0-9]+/g, " ").trim();
}

/**
 * Normalise un domaine (côté `org.domain` ou URL).
 * Le module `match/domaine` porte la règle ; la forme ancienne reste en repli
 * pour les valeurs qui ne sont pas des domaines (historique de données).
 */
export function normalizeDomain(d: string): string {
  return normalizeDomainValue(d) ?? stripAccents(d.trim()).replace(/^www\./, "").replace(/\/.*$/, "").replace(/\.$/, "");
}

/** Extrait le domaine d'un indice, y compris avec scheme, port ou chemin. */
export function extractDomain(hint: string): string | null {
  return domainFromHint(hint);
}

/**
 * Ligne `org` → entrée d'index pré-normalisée.
 */
export function toIndexEntry(o: OrgRow, aliasSigle?: string): OrgIndexEntry {
  const nameNorm = normalizeName(o.name);
  return {
    ...o,
    nameNorm,
    domainNorm: o.domain ? normalizeDomain(o.domain) : null,
    websiteDomain: o.website ? extractDomain(o.website) : null,
    cityNorm: o.city ? normalizeName(o.city) : null,
    // Jetons distincts, et sans les termes techniques génériques : « CODE
    // 202 (CODE 202) » ne doit pas compter comme un nom à deux jetons.
    nameTokens: [...new Set(nameNorm.split(" ").filter((t) => t.length >= 4 && !GENERIC_TOKENS.has(t)))],
    ...(aliasSigle ? { aliasSigle } : {}),
  };
}


/**
 * Test de présence d'une expression complète (frontières de mot) dans une
 * chaîne normalisée. `normalizeName` ayant remplacé toute ponctuation par
 * des espaces, un simple padding suffit — pas de regex à recompiler.
 */
function containsPhrase(hintNorm: string, phrase: string): boolean {
  if (!phrase) return false;
  return ` ${hintNorm} `.includes(` ${phrase} `);
}

/**
 * `GENERIC_TOKENS` vit dans `match/normalisation.ts` avec `normalizeNom` :
 * le moteur et les règles de précision partagent la même définition. Le
 * ré-export au sommet du fichier garde les appelants historiques compatibles.
 */

/** Vrai si le jeton porte une information : ni trop court, ni générique. */
function isDiscriminating(token: string): boolean {
  // Trois caractères minimum : à deux, un org porte des fragments de pays/TLD
  // — « JP & CO » fondait un rattachement à 0,75 sur « wakao.co.jp » et
  // « IN'CO CONSULTING » sur « plasmagen.co.in » (mesuré le 2026-11-21 sur
  // 180 revendications). Un sigle utile fait au moins trois lettres.
  return token.length >= 3 && !GENERIC_TOKENS.has(token);
}

/**
 * Score d'un organisme pour un indice donné. La responsabilité du seuil
 * reste dans `matchOrgInIndex` ; cette fonction renvoie 0..1.
 *
 * Le nom est comparé par jetons entiers : « travel » ne doit pas rapprocher
 * « Avel », ni « davinci » « Vinci ». Le containment de sous-chaîne n'est
 * volontairement pas utilisé.
 */
function scoreEntry(
  hintNorm: string,
  hintTokens: Set<string>,
  hintDomain: string | null,
  e: OrgIndexEntry
): { score: number; via: "domain" | "name" } {
  let best = 0;
  // Le libellé suit la preuve qui a *donné* le meilleur score, pas la simple
  // présence d'un domaine dans l'indice : un nom exact à 0,9 doit passer par
  // le modèle et les règles de précision, même si un domaine partiel traîne.
  let bestVia: "domain" | "name" = "name";
  const consider = (score: number, via: "domain" | "name") => {
    if (score > best || (score === best && score > 0 && via === "name" && bestVia === "domain")) {
      best = score;
      bestVia = via;
    }
  };

  // Un alias officiel exact est un indice de nom, pas une clé : il arrive au
  // même score 0,7 que le jeton unique, et c'est `sigle-confirme` qui tranche
  // ensuite (ambiguïté, dénomination divergente).
  if (e.aliasSigle && normaliseSigle(hintNorm) === e.aliasSigle) consider(0.7, "name");

  // Étiquettes du domaine, TLD exclu : « black-star.fr » → { black, star }.
  // Le domaine reste un indice de **nom**, scoré par les mêmes règles : il
  // plafonne à 0,75 et ne peut jamais déclencher une promotion automatique.
  const stemTokens =
    hintDomain === null
      ? null
      : new Set(
          hintDomain
            .split(".")
            .slice(0, -1)
            .join(" ")
            .split(" ")
            .filter((t) => t.length >= 2)
        );

  // 1. Domaine : la normalisation et la prudence sur les sous-domaines
  // génériques vivent dans `match/domaine` (mail.exemple.com ≠ exemple.com).
  if (hintDomain) {
    consider(domainAffinity(hintDomain, e.domainNorm), "domain");
    if (memesDomaines(hintDomain, e.websiteDomain)) consider(0.9, "domain");
  }

  // 2. Nom normalisé : égalité, ou tous les jetons du nom présent dans l'indice.
  if (hintNorm && e.nameNorm) {
    if (hintNorm === e.nameNorm) {
      consider(0.9, "name");
    } else {
      const orgTokens = [...new Set(e.nameNorm.split(" ").filter(isDiscriminating))];
      const allPresent =
        (orgTokens.length > 0 && orgTokens.every((t) => hintTokens.has(t))) ||
        (stemTokens !== null && orgTokens.length > 0 && orgTokens.every((t) => stemTokens.has(t)));
      if (allPresent && orgTokens.length >= 2) consider(0.75, "name");
      else if (
        orgTokens.length === 1 &&
        orgTokens[0].length >= 5 &&
        hintTokens.has(orgTokens[0]) &&
        hintTokens.size <= 2
      ) {
        consider(0.7, "name");
      }
    }
  }

  // 3. Ville + nom : la ville seule ne désigne pas une organisation.
  if (hintNorm && e.cityNorm && containsPhrase(hintNorm, e.cityNorm)) {
    const cityTokens = new Set(e.cityNorm.split(" ").filter(Boolean));
    const nonCityTokens = e.nameTokens.filter((t) => !cityTokens.has(t));
    if (nonCityTokens.some((t) => hintTokens.has(t))) consider(0.6, "name");
  }

  return { score: best, via: bestVia };
}

export type OrgMatchDetail = { match: OrgMatch | null; tied: number[] };

/**
 * Rapproche un indice d'une organisation de l'index pré-normalisé.
 *
 * À score égal entre plusieurs organisations, le moteur ne tranche plus par
 * l'identifiant le plus bas (mesure : 84 417 groupes `name_norm` dupliqués) :
 * il rend `tied` et aucun match, comme `match/core.ts`. La revue humaine
 * départage. `matchOrgInIndex` garde la signature historique (match seul).
 */
export function analyserOrgMatch(hint: string, index: OrgIndexEntry[]): OrgMatchDetail {
  const trimmed = hint.trim();
  if (!trimmed) return { match: null, tied: [] };
  const hintNorm = normalizeName(trimmed);
  const hintDomain = extractDomain(trimmed);
  if (!hintNorm && !hintDomain) return { match: null, tied: [] };
  const hintTokens = new Set(hintNorm.split(" ").filter(Boolean));

  // Chaîne de résolution des indices-domaines. On s'arrête au premier étage
  // qui réussit : un refus pour ambiguïté à l'étage 2 n'est jamais contourné
  // par le score de nom, qui n'exige pas l'unicité des candidates.
  let resolution: ResolutionDomaine | null = null;
  let borne: number | null = null;
  if (hintDomain) {
    resolution = resoudreDomaine(trimmed, index);
    if (resolution.etape === "exact") {
      return { match: { orgId: resolution.orgId!, confidence: resolution.confidence, via: "domain" }, tied: [] };
    }
    if (resolution.etape !== "racine") return { match: null, tied: [] }; // étage 3 : revue
    borne = resolution.orgId;
  }

  // Une organisation peut entrer plusieurs fois dans l'index (alias) : un
  // seul orgId par score retenu, sinon ses propres alias créeraient un faux
  // départage.
  const parOrg = new Map<number, OrgMatch>();
  for (const e of index) {
    if (borne !== null && e.id !== borne) continue;
    const { score, via } = scoreEntry(hintNorm, hintTokens, hintDomain, e);
    if (score < MIN_CONFIDENCE) continue;
    const precedent = parOrg.get(e.id);
    if (!precedent || score > precedent.confidence) {
      parOrg.set(e.id, { orgId: e.id, confidence: score, via });
    }
  }
  let best: OrgMatch | null = null;
  for (const candidat of parOrg.values()) {
    if (!best || candidat.confidence > best.confidence) best = candidat;
  }
  if (!best && resolution?.orgId !== null && resolution?.orgId !== undefined) {
    best = { orgId: resolution.orgId, confidence: resolution.confidence, via: "name" };
  }
  if (!best) return { match: null, tied: [] };
  const tied = [...parOrg.values()]
    .filter((candidat) => candidat.orgId !== best!.orgId && candidat.confidence === best!.confidence)
    .map((candidat) => candidat.orgId)
    .sort((a, b) => a - b);
  if (tied.length > 0) return { match: null, tied: [best.orgId, ...tied] };
  return { match: best, tied: [] };
}

/** Signature historique : le meilleur match, ou null (égalité comprise). */
export function matchOrgInIndex(hint: string, index: OrgIndexEntry[]): OrgMatch | null {
  return analyserOrgMatch(hint, index).match;
}
