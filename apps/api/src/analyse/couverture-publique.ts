/**
 * Chiffre de couverture servi par GET /api/couverture.
 *
 * La source est le rapport publié par `scripts/mesure-couverture-systeme.mts`,
 * pas un recalcul à chaque appel : deux requêtes HTTP donneront toujours la
 * même chose. Au premier appel, l'empreinte SHA-256 du corpus est recalculée
 * et comparée à celle du rapport ; un corpus modifié sans nouvelle mesure
 * fait échouer cet appel (la route répond 503) plutôt que de servir un
 * chiffre qui ne le décrit plus — mais l'import du module ne lit ni ne hache
 * rien, donc le service démarre même si le rapport est illisible.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { RapportCouverture } from "./couverture-base.js";
import { hashCorpus } from "./corpus-couverture.js";

const RAPPORT = fileURLToPath(
	new URL("../../../../bench/results/couverture-mesuree.json", import.meta.url),
);

export type CouverturePublique = RapportCouverture;

export function lireCouverturePublique(): CouverturePublique {
	const rapport = JSON.parse(readFileSync(RAPPORT, "utf8")) as CouverturePublique;
	const empreinte = hashCorpus();
	if (rapport.hashCorpus !== empreinte) {
		throw new Error(
			`couverture-mesuree.json décrit l'empreinte ${rapport.hashCorpus} mais le corpus vaut ${empreinte} ; rejouer scripts/mesure-couverture-systeme.mts`,
		);
	}
	if (typeof rapport.publication?.publiable !== "boolean") {
		throw new Error(
			"couverture-mesuree.json ne porte pas le verdict des seuils de publication ; rejouer scripts/mesure-couverture-systeme.mts",
		);
	}
	return rapport;
}

let cache: CouverturePublique | null = null;

/**
 * Mesure figée, lue + hachée au premier appel seulement, puis mémoïsée :
 * ni le corpus ni la publication ne changent pendant le service. Un échec
 * (lecture, analyse ou empreinte discordante) n'est pas mis en cache : le
 * prochain appel retente, et l'appelant décide du sort à lui réserver.
 */
export function getCouverturePublique(): CouverturePublique {
	cache ??= lireCouverturePublique();
	return cache;
}

/**
 * Accès paresseux conservé pour les importeurs existants : la création du
 * proxy ne lit rien ; chaque accès délègue à `getCouverturePublique()`, donc
 * l'import du module ne peut plus empêcher le démarrage du service.
 */
export const COUVERTURE_PUBLIQUE: CouverturePublique = new Proxy(
	{} as CouverturePublique,
	{
		get: (_cible, prop) => Reflect.get(getCouverturePublique(), prop),
		set: (_cible, prop, valeur) => Reflect.set(getCouverturePublique(), prop, valeur),
		has: (_cible, prop) => prop in getCouverturePublique(),
		ownKeys: () => Reflect.ownKeys(getCouverturePublique()),
		getOwnPropertyDescriptor: (_cible, prop) =>
			Reflect.getOwnPropertyDescriptor(getCouverturePublique(), prop),
	},
);
