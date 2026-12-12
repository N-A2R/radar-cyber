/**
 * S2.4 — précision et couverture de la règle `sigle-confirme`, corpus gelé
 * et frais, avant/après. Publie `bench/results/precision-sigles.json`.
 *
 * Instruments (mêmes fichiers et mêmes définitions que
 * `scripts/precision-branchement.mts`) :
 *   A. corpus gelé — `bench/precision/corpus-v1.json` (500 entrées avec
 *      verdicts `exacte|partielle|hors_sujet|indecidable`) ;
 *   B. échantillon frais — `bench/precision/frais-500.json` (500, idem) ;
 *   C. jeu d'or — les 50 cas de `bench/precision/gold-v1.json` (16 pièges
 *      `ecartee`, 34 `conserve`), rejoués sur le corpus gelé ;
 *   D. file réelle des 220 — relevé gelé dans
 *      `bench/results/precision-branchement.json` (16 rattachements moteur).
 *      Aucun verdict n'existe pour cette file : seule sa couverture est
 *      mesurable, sa précision est publiée `null` avec le motif.
 *
 * Périmètre de la règle (celui de S2.3, `scripts/mesure-sigles.mts`) :
 * `via=name` et `confidence=0.7`, et un sigle extrait par `sigleDeIndice`.
 * Tous les dénominateurs sont publiés : total, périmètre, avec-sigle.
 *
 * Avant/après, à périmètre constant :
 *   - avant = règles S2/S3 évaluées **sans** décision du registre
 *     (`ecarteeParRegles` sans `sigle`) : `1-sigle` refuse tout le périmètre ;
 *   - après = même appel avec la décision de production : contexte de la
 *     source (`contexteSigleDepuisSource`) puis `deciderSigleDepuisRegistre`,
 *     candidat fixé à l'organisation du corpus (comme S2.3 ; la redirection
 *     vers une autre organisation de `resoudreSigle` n'est pas mesurée ici,
 *     les verdicts portent sur le couple indice×organisation du corpus) ;
 *   - référence `moteurSansRegle1Sigle` = le périmètre entier rattaché :
 *     la précision brute du moteur avant toute règle, dénominateur publié.
 *
 * Précision (formule de `precision-branchement.mts`) :
 * `(exacte + partielle/2) / (exacte + partielle + hors_sujet)` sur les
 * rattachements conservés ; `indecidable` et verdict absent hors
 * dénominateur. Couverture sigle = rattachements conservés / périmètre.
 * Aucune écriture en base : seules les lectures du registre sont faites.
 *
 * Rejouer :
 *   DATABASE_URL=postgres://radar:radar@localhost:5433/radar \
 *     apps/api/node_modules/.bin/tsx scripts/mesure-precision-sigles.mts
 *   # --json=<fichier> --gele=<fichier> --frais=<fichier> pour changer les entrées
 */
import { readFileSync, writeFileSync } from "node:fs";
import { closePools } from "../apps/api/src/db.js";
import { ecarteeParRegles, REGLE_SIGLE, type TraceRegle } from "../apps/api/src/match/regles-precision.js";
import {
	contexteSigleDepuisSource,
	deciderSigleDepuisRegistre,
	sigleDeIndice,
	SQL_ALIAS_SIGLE,
	SQL_CANDIDATS_SIGLE,
	type DecisionSigle,
} from "../apps/api/src/match/sigles.js";

const argv = process.argv.slice(2);
const option = (nom: string): string | undefined =>
	argv.find((a) => a.startsWith(`--${nom}=`))?.split("=").slice(1).join("=");
const GELE = option("gele") ?? "bench/precision/corpus-v1.json";
const FRAIS = option("frais") ?? "bench/precision/frais-500.json";
const SORTIE = option("json") ?? "bench/results/precision-sigles.json";
process.env.PRECISION_RULES = "on";

type Verdict = "exacte" | "partielle" | "hors_sujet" | "indecidable";
type Entree = {
	ordre: number;
	indice: string;
	confiance: number;
	via: string;
	org: { id: number; name: string };
	verdict: { verdict: string } | null;
};
type Corpus = { entrees: Entree[] };
type CasOr = { ordreCorpus: number; comportementAttendu: "conserve" | "ecartee" };

/** Même formule que `precision-branchement.mts:precision`. */
function precision(verdicts: Array<string | null>): number | null {
	const compte = { exacte: 0, partielle: 0, hors_sujet: 0 };
	for (const x of verdicts) if (x && x in compte) compte[x as keyof typeof compte]++;
	const den = compte.exacte + compte.partielle + compte.hors_sujet;
	return den > 0 ? (compte.exacte + compte.partielle / 2) / den : null;
}

function verdictsComp({ exacte = 0, partielle = 0, hors_sujet = 0, indecidable = 0, autre = 0 }: Partial<Record<Verdict | "autre", number>> = {}) {
	return { exacte, partielle, hors_sujet, indecidable, autre };
}

type VerdictsComp = ReturnType<typeof verdictsComp>;
function compterVerdicts(liste: Array<{ verdict: string | null }>): VerdictsComp {
	const c = verdictsComp();
	for (const x of liste) {
		if (x.verdict === "exacte") c.exacte++;
		else if (x.verdict === "partielle") c.partielle++;
		else if (x.verdict === "hors_sujet") c.hors_sujet++;
		else if (x.verdict === "indecidable") c.indecidable++;
		else c.autre++;
	}
	return c;
}

function evaluer(
	indice: string,
	via: "domain" | "name",
	confidence: number,
	orgName: string,
	orgId: number,
	decision?: DecisionSigle,
): { regle: string | null; trace: TraceRegle } {
	const trace: TraceRegle = { regle: "", accepte: false };
	const regle = ecarteeParRegles({ indice, via, confidence, orgName, orgId, sigle: decision }, trace);
	return { regle, trace };
}

/** Décision de production sur le candidat fixé (contexte source inclus). */
async function deciderPour(e: Entree, sigle: string): Promise<DecisionSigle> {
	const contexte = await contexteSigleDepuisSource(e.org.id, e.indice);
	return deciderSigleDepuisRegistre(sigle, contexte);
}

type DetailPerimetre = {
	ordre: number;
	indice: string;
	orgId: number;
	orgName: string;
	verdict: string | null;
	sigle: string | null;
	motif: string;
	candidats: number | null;
	confirmeMemeOrg: boolean;
	regleAvant: string;
	regleApres: string;
};
/** Rejoue le périmètre sigle d'un corpus, avant (sans) et après (avec) décision. */
async function rejouerPerimetre(entrees: Entree[]): Promise<DetailPerimetre[]> {
	// Décisions résolues en lots concurrents : les requêtes registre sont
	// inchangées, seule l'attente est parallélisée (et dédupliquée par
	// sigle+contexte). L'ordre du détail reste celui du corpus.
	const CONCURRENCE = 8;
	const cache = new Map<string, Promise<DecisionSigle>>();
	const deciderCache = (e: Entree, sigle: string): Promise<DecisionSigle> => {
		const cle = `${sigle}|${e.org.id}|${e.indice}`;
		let p = cache.get(cle);
		if (!p) { p = deciderPour(e, sigle); cache.set(cle, p); }
		return p;
	};
	const parOrdre = new Map<number, DecisionSigle | undefined>();
	const aResoudre: Array<{ entree: Entree; sigle: string }> = [];
	for (const e of entrees) {
		if (e.via !== "name" || e.confiance !== 0.7) continue;
		const sigle = sigleDeIndice(e.indice, e.org.name);
		if (sigle) aResoudre.push({ entree: e, sigle });
	}
	for (let i = 0; i < aResoudre.length; i += CONCURRENCE) {
		const lot = aResoudre.slice(i, i + CONCURRENCE);
		const decisions = await Promise.all(lot.map(({ entree, sigle }) => deciderCache(entree, sigle)));
		lot.forEach(({ entree }, j) => parOrdre.set(entree.ordre, decisions[j]));
	}
	const detail: DetailPerimetre[] = [];
	for (const e of entrees) {
		if (e.via !== "name" || e.confiance !== 0.7) continue;
		const avant = evaluer(e.indice, "name", e.confiance, e.org.name, e.org.id);
		const sigle = sigleDeIndice(e.indice, e.org.name);
		const decision = sigle ? parOrdre.get(e.ordre) : undefined;
		const apres = evaluer(e.indice, "name", e.confiance, e.org.name, e.org.id, decision);
		detail.push({
			ordre: e.ordre, indice: e.indice, orgId: e.org.id, orgName: e.org.name,
			verdict: e.verdict?.verdict ?? null, sigle,
			motif: decision?.motif ?? "hors-perimetre-sigle",
			candidats: decision?.candidats ?? null,
			confirmeMemeOrg: Boolean(decision?.accepte && decision.orgId === e.org.id),
			regleAvant: avant.regle ?? "accepte", regleApres: apres.regle ?? "accepte",
		});
	}
	return detail;
}

function blocRegime(detail: DetailPerimetre[], cle: "regleAvant" | "regleApres") {
	const conserves = detail.filter((d) => d[cle] === "accepte");
	const verdicts = compterVerdicts(conserves);
	const denPrecision = verdicts.exacte + verdicts.partielle + verdicts.hors_sujet;
	return {
		rattachements: conserves.length,
		couvertureSurPerimetre: detail.length > 0 ? conserves.length / detail.length : null,
		precision: precision(conserves.map((d) => d.verdict)),
		precisionDenominateur: denPrecision,
		precisionMotif: denPrecision > 0 ? null : "aucun rattachement conservé avec verdict exacte/partielle/hors_sujet",
		verdictsConserves: verdicts,
	};
}

async function mesurerCorpus(nom: string, fichier: string) {
	const corpus = JSON.parse(readFileSync(fichier, "utf8")) as Corpus;
	const detail = await rejouerPerimetre(corpus.entrees);
	const parMotif: Record<string, number> = {};
	for (const d of detail) parMotif[d.motif] = (parMotif[d.motif] ?? 0) + 1;
	const avecSigle = detail.filter((d) => d.sigle !== null);
	// Référence moteur : tout le périmètre rattaché, sans la règle 1-sigle.
	const verdictsPerimetre = compterVerdicts(detail);
	const denMoteur = verdictsPerimetre.exacte + verdictsPerimetre.partielle + verdictsPerimetre.hors_sujet;
	return {
		instrument: nom,
		fichier,
		denominateurs: {
			total: corpus.entrees.length,
			perimetreRegle1Sigle: detail.length,
			avecSigleExtrait: avecSigle.length,
			verdictsPerimetre,
		},
		moteurSansRegle1Sigle: {
			rattachements: detail.length,
			couvertureSurPerimetre: 1,
			precision: precision(detail.map((d) => d.verdict)),
			precisionDenominateur: denMoteur,
			verdictsRattaches: verdictsPerimetre,
		},
		avantSansDecision: blocRegime(detail, "regleAvant"),
		apresAvecDecision: blocRegime(detail, "regleApres"),
		confirmesMemeOrg: detail.filter((d) => d.confirmeMemeOrg).length,
		confirmesAutreOrg: detail.filter((d) => d.motif === "confirme" && !d.confirmeMemeOrg).length,
		parMotif,
		detail,
	};
}

const gele = await mesurerCorpus("corpus gelé (bench/precision/corpus-v1.json)", GELE);
const frais = await mesurerCorpus("échantillon frais (bench/precision/frais-500.json)", FRAIS);
console.log(`Gelée : périmètre ${gele.denominateurs.perimetreRegle1Sigle}/${gele.denominateurs.total}, ` +
	`avant ${gele.avantSansDecision.rattachements} rattachement(s), après ${gele.apresAvecDecision.rattachements} ` +
	`(précision ${gele.apresAvecDecision.precision}, couverture ${gele.apresAvecDecision.couvertureSurPerimetre}).`);
console.log(`Frais : périmètre ${frais.denominateurs.perimetreRegle1Sigle}/${frais.denominateurs.total}, ` +
	`avant ${frais.avantSansDecision.rattachements} rattachement(s), après ${frais.apresAvecDecision.rattachements} ` +
	`(précision ${frais.apresAvecDecision.precision}, couverture ${frais.apresAvecDecision.couvertureSurPerimetre}).`);

// Jeu d'or (§C) : les 50 cas évalués comme S2.3 — décision contextualisée
// dans le périmètre sigle, règles seules hors périmètre.
const gold = JSON.parse(readFileSync("bench/precision/gold-v1.json", "utf8")) as { cas: CasOr[] };
const corpusGeleBrut = JSON.parse(readFileSync(GELE, "utf8")) as Corpus;
const entreeParOrdre = new Map(corpusGeleBrut.entrees.map((e) => [e.ordre, e]));
const parOrdreDetail = new Map(gele.detail.map((d) => [d.ordre, d]));
const jeuDor = { cas: gold.cas.length, piegesEcartes: 0, piegesPasses: 0, conservesIntacts: 0, ecarts: [] as unknown[] };
let dorHorsPerimetre = 0;
for (const cas of gold.cas) {
	const e = entreeParOrdre.get(cas.ordreCorpus);
	if (!e) continue;
	const d = parOrdreDetail.get(cas.ordreCorpus);
	let regle: string;
	let sigle: string | null;
	let motif: string | null;
	if (d) { regle = d.regleApres; sigle = d.sigle; motif = d.motif; }
	else {
		dorHorsPerimetre++;
		const via = e.via === "domain" ? "domain" : "name";
		regle = evaluer(e.indice, via, e.confiance, e.org.name, e.org.id).regle ?? "accepte";
		sigle = null; motif = null;
	}
	const conserve = regle === "accepte";
	if (cas.comportementAttendu === "ecartee") {
		if (conserve) { jeuDor.piegesPasses++; jeuDor.ecarts.push({ ordre: cas.ordreCorpus, indice: e.indice, sigle, motif, attendu: "ecartee" }); }
		else jeuDor.piegesEcartes++;
	} else if (conserve) jeuDor.conservesIntacts++;
	else jeuDor.ecarts.push({ ordre: cas.ordreCorpus, indice: e.indice, regle, attendu: "conserve" });
}
console.log(`Jeu d'or : ${jeuDor.piegesEcartes} pièges écartés, ${jeuDor.piegesPasses} passé(s), ${jeuDor.conservesIntacts} conserves intacts, ${dorHorsPerimetre} cas hors périmètre sigle.`);

// File réelle des 220 (§D) : couverture seulement, aucun verdict n'existe.
type RefusFile = { id: number; regle: string; indice: string; orgId: number; orgName: string; via: "domain" | "name"; confidence: number };
const branchement = JSON.parse(readFileSync("bench/results/precision-branchement.json", "utf8")) as {
	fluxReel: { volume: number; sansRattachement: number; regimeOn: { refus: RefusFile[] } };
};
const file = branchement.fluxReel.regimeOn.refus;
let acceptesAvantF = 0, acceptesApresF = 0;
const parMotifF: Record<string, number> = {};
const detailF: Record<string, unknown>[] = [];
for (const r of file) {
	const avant = evaluer(r.indice, r.via, r.confidence, r.orgName, r.orgId);
	if (avant.regle === null) acceptesAvantF++;
	const sigle = r.via === "name" && r.confidence === 0.7 ? sigleDeIndice(r.indice, r.orgName) : null;
	const entreeFactice: Entree = { ordre: r.id, indice: r.indice, confiance: r.confidence, via: r.via, org: { id: r.orgId, name: r.orgName }, verdict: null };
	const decision = sigle ? await deciderPour(entreeFactice, sigle) : undefined;
	const apres = evaluer(r.indice, r.via, r.confidence, r.orgName, r.orgId, decision);
	if (apres.regle === null) acceptesApresF++;
	const motif = decision?.motif ?? "hors-perimetre-sigle";
	parMotifF[motif] = (parMotifF[motif] ?? 0) + 1;
	detailF.push({ id: r.id, indice: r.indice, orgId: r.orgId, orgName: r.orgName, via: r.via, confidence: r.confidence, sigle, candidats: decision?.candidats ?? null, motif, avant: avant.regle ?? "accepte", apres: apres.regle ?? "accepte" });
}

const sortie = {
	vague: "couverture",
	etape: "S2.4",
	date: new Intl.DateTimeFormat("fr-CA", { timeZone: "Europe/Paris" }).format(new Date()),
	regle: REGLE_SIGLE,
	protocole:
		"Corpus gelé = bench/precision/corpus-v1.json (500 verdicts), frais = bench/precision/frais-500.json (500 verdicts). " +
		"Périmètre sigle = via=name, confiance 0,7, sigle extrait par sigleDeIndice (dénominateurs publiés par corpus). " +
		"Avant = ecarteeParRegles sans décision du registre ; après = même appel avec la décision contextualisée de production " +
		"(contexteSigleDepuisSource + deciderSigleDepuisRegistre), candidat fixé à l'organisation du corpus, lecture seule. " +
		"Précision = (exacte + partielle/2)/(exacte+partielle+hors_sujet) sur les rattachements conservés (formule precision-branchement) ; " +
		"couverture sigle = rattachements conservés / périmètre. moteurSansRegle1Sigle = périmètre entier rattaché (référence avant toute règle).",
	requetesSQL: { candidats: SQL_CANDIDATS_SIGLE, aliasSigle: SQL_ALIAS_SIGLE },
	definitions: {
		precision: "(exacte + partielle/2) / (exacte + partielle + hors_sujet), verdicts des rattachements conservés uniquement ; indecidable hors dénominateur",
		couverture: "rattachements conservés / perimetreRegle1Sigle",
		perimetre: "entrees via=name et confiance=0.7 (regle 1-sigle) ; avecSigleExtrait = sous-ensemble muni d'un sigleDeIndice non nul",
	},
	corpusGele: gele,
	corpusFrais: frais,
	jeuDor: { ...jeuDor, casHorsPerimetreSigle: dorHorsPerimetre, casDansLePerimetre: gold.cas.length - dorHorsPerimetre },
	file220: {
		volume: branchement.fluxReel.volume,
		sansRattachement: branchement.fluxReel.sansRattachement,
		rattachementsMoteur: file.length,
		acceptesAvant: acceptesAvantF,
		acceptesApres: acceptesApresF,
		couvertureAvant: file.length > 0 ? acceptesAvantF / file.length : null,
		couvertureApres: file.length > 0 ? acceptesApresF / file.length : null,
		precisionAvant: null,
		precisionApres: null,
		precisionMotif: "aucun verdict humain sur la file réelle des 220 : précision non mesurable, couverture seule publiée",
		parMotif: parMotifF,
		detail: detailF,
	},
};
writeFileSync(SORTIE, JSON.stringify(sortie, null, "\t") + "\n");
console.log(`Résultat écrit : ${SORTIE}`);
if (jeuDor.piegesPasses > 0) process.exitCode = 1;
await closePools();
