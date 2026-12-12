/**
 * Écriture reproductible des exports ML : NDJSON en flux avec empreinte
 * SHA-256 calculée à l'écriture, et manifeste JSON.
 */
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createWriteStream, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export type EcritureResultat = {
	lignes: number;
	octets: number;
	sha256: string;
};

/**
 * Écrit une ligne JSON par élément, en respectant la contre-pression, et
 * renvoie le décompte, la taille et l'empreinte du fichier réellement écrit.
 */
export async function ecrireNdjson(
	chemin: string,
	lignes: Iterable<string>,
): Promise<EcritureResultat> {
	mkdirSync(dirname(chemin), { recursive: true });
	const hash = createHash("sha256");
	const flux = createWriteStream(chemin);
	let count = 0;
	let octets = 0;
	for (const ligne of lignes) {
		const texte = ligne.endsWith("\n") ? ligne : `${ligne}\n`;
		hash.update(texte);
		octets += Buffer.byteLength(texte);
		count += 1;
		if (!flux.write(texte)) await once(flux, "drain");
	}
	flux.end();
	await once(flux, "finish");
	return { lignes: count, octets, sha256: hash.digest("hex") };
}

/** Écrit un manifeste JSON indenté (seed, comptes, empreintes, ratio atteint). */
export function ecrireManifeste(chemin: string, manifeste: unknown): void {
	mkdirSync(dirname(chemin), { recursive: true });
	writeFileSync(chemin, `${JSON.stringify(manifeste, null, 2)}\n`);
}

/** Date ISO au jour près, pour des noms de fichiers reproductibles. */
export function jourISO(date = new Date()): string {
	return date.toISOString().slice(0, 10);
}
