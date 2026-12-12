/**
 * Remplit `org.siren` depuis `org.entity_code` pour les sources où
 * `entity_code` EST un SIREN par construction.
 *
 * Cause : les chargeurs de manques du référentiel (`lot-reprise-na`,
 * `exa-manques`) écrivaient le SIREN du registre officiel dans `entity_code`
 * seulement. Les organisations existaient donc par leur nom, mais restaient
 * introuvables par SIREN, et toute déduplication par identité légale les
 * manquait.
 *
 * Règles (aucun SIREN inventé) :
 *   - seules les sources listées ci-dessous sont touchées : `finess` range un
 *     numéro FINESS dans `entity_code`, jamais un SIREN ;
 *   - `siren` doit être NULL : un SIREN déjà posé, même différent, n'est
 *     jamais écrasé ;
 *   - `entity_code` doit être 9 chiffres et de checksum Luhn valide ;
 *   - aucun autre `org` ne doit déjà porter ce SIREN (index unique partiel).
 *
 *   tsx scripts/backfill-siren-entity-code.mts            # dry-run
 *   tsx scripts/backfill-siren-entity-code.mts --apply
 */
import { closePools, query, withTransaction } from "../apps/api/src/db.js";

/** Sources dont `entity_code` est un SIREN (jamais `finess`, qui est un FINESS). */
const SOURCES_SIREN = ["lot-reprise-na", "exa-manques"];

const APPLY = process.argv.includes("--apply");

/** Checksum Luhn d'un SIREN à 9 chiffres. */
function luhnValide(siren: string): boolean {
	let somme = 0;
	for (let i = 0; i < siren.length; i++) {
		let d = Number(siren[siren.length - 1 - i]);
		if (i % 2 === 1) {
			d *= 2;
			if (d > 9) d -= 9;
		}
		somme += d;
	}
	return somme % 10 === 0;
}

type Ligne = { id: number; name: string; entity_source: string; entity_code: string; ville: string | null };

const SQL_CANDIDATS = `
	SELECT o.id, o.name, o.entity_source, o.entity_code, o.city AS ville
	  FROM org o
	 WHERE o.siren IS NULL
	   AND o.entity_source = ANY($1)
	   AND o.entity_code ~ '^[0-9]{9}$'
	   AND NOT EXISTS (SELECT 1 FROM org d WHERE d.siren = o.entity_code)
	 ORDER BY o.id`;

const candidats = (await query<Ligne>(SQL_CANDIDATS, [SOURCES_SIREN])).rows;
const retenus = candidats.filter((c) => luhnValide(c.entity_code));
const rejetes = candidats.filter((c) => !luhnValide(c.entity_code));

const avant = (
	await query<{ n: string }>(
		"SELECT count(*)::text AS n FROM org WHERE entity_source = ANY($1) AND siren IS NULL AND entity_code ~ '^[0-9]{9}$'",
		[SOURCES_SIREN],
	)
).rows[0]?.n;

console.log(`[backfill-siren] ${APPLY ? "APPLIQUÉ" : "dry-run"} · sources ${SOURCES_SIREN.join(", ")}`);
console.log(`[backfill-siren] avant : ${avant} org(s) avec entity_code SIREN mais siren NULL`);
console.log(`[backfill-siren] candidats sans conflit : ${candidats.length} · Luhn valide : ${retenus.length} · rejetés : ${rejetes.length}`);
for (const r of rejetes) console.log(`[backfill-siren] REJET luhn ${r.entity_code} ${r.name.slice(0, 60)}`);

if (APPLY && retenus.length > 0) {
	await withTransaction(async (client) => {
		for (const c of retenus) {
			// Re-vérifié dans la transaction : la condition no-conflict et siren NULL.
			const r = await client.query(
				`UPDATE org SET siren = entity_code
				  WHERE id = $1 AND siren IS NULL AND entity_code ~ '^[0-9]{9}$'
				    AND NOT EXISTS (SELECT 1 FROM org d WHERE d.siren = org.entity_code)`,
				[c.id],
			);
			if ((r.rowCount ?? 0) !== 1) throw new Error(`backfill: org ${c.id} n'a plus rempli les conditions`);
		}
	});
	console.log(`[backfill-siren] ${retenus.length} org(s) mises à jour`);
}

const apres = (
	await query<{ n: string }>(
		"SELECT count(*)::text AS n FROM org WHERE entity_source = ANY($1) AND siren IS NULL AND entity_code ~ '^[0-9]{9}$'",
		[SOURCES_SIREN],
	)
).rows[0]?.n;
const doublons = (
	await query<{ n: string }>("SELECT count(*)::text AS n FROM (SELECT siren FROM org WHERE siren IS NOT NULL GROUP BY siren HAVING count(*) > 1) d")
).rows[0]?.n;
const incoherents = (
	await query<{ n: string }>(
		"SELECT count(*)::text AS n FROM org WHERE entity_source = ANY($1) AND siren IS NOT NULL AND entity_code ~ '^[0-9]{9}$' AND siren <> entity_code",
		[SOURCES_SIREN],
	)
).rows[0]?.n;

console.log(`[backfill-siren] ${APPLY ? "après" : "état courant"} : ${apres} org(s) restantes sans siren`);
console.log(`[backfill-siren] contre-épreuves : SIREN en doublon ${doublons} (attendu 0) · siren <> entity_code ${incoherents} (attendu 0)`);
await closePools();
process.exit(doublons !== "0" || incoherents !== "0" ? 1 : 0);
