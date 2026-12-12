import type { FastifyInstance } from "fastify";
import { query } from "../db.js";
import { construireDossier, type EtatSysteme } from "../analyse/dossier-reprise.js";
import { detecterRupturesDepuisBase } from "../analyse/rupture.js";

/**
 * GET /api/dossier — le dossier de reprise en JSON, pour le front et l'audit.
 * Chaque chiffre vient d'une requête ; ce qui n'est pas mesuré est écrit
 * « non mesuré » côté analyse/dossier-reprise.ts.
 */
export default async function (app: FastifyInstance) {
	app.get("/dossier", async () => {
		// null = non mesuré : une requête en échec ne doit pas s'afficher « 0 ».
		const get = async (sql: string): Promise<number | null> => {
			try {
				const r = await query<{ n: number }>(sql);
				return r.rows[0]?.n ?? null;
			} catch {
				return null;
			}
		};
		const organisations = await get("SELECT count(*)::int AS n FROM org");
		const sources = await get("SELECT count(*)::int AS n FROM source");
		const sourcesActives = await get("SELECT count(*)::int AS n FROM source WHERE enabled IS NOT DISTINCT FROM true");
		let sourcesMuettes: number | null = null;
		try {
			const r = await query<{ n: number }>(
				`SELECT count(*)::int AS n FROM source s
				 WHERE NOT EXISTS (SELECT 1 FROM event e WHERE e.source_id = s.id AND e.created_at >= now() - interval '24 hours')
				   AND s.enabled IS NOT DISTINCT FROM true`,
			);
			sourcesMuettes = r.rows[0]?.n ?? null;
		} catch {
			// Requête sources muettes en échec : non mesuré (null), pas 0.
			sourcesMuettes = null;
		}
		const evenements = await get("SELECT count(*)::int AS n FROM event");
		const evenements30j = await get("SELECT count(*)::int AS n FROM event WHERE created_at >= now() - interval '30 days'");
		const indicateurs = await get("SELECT count(*)::int AS n FROM indicator");
		const alertes = await get("SELECT count(*)::int AS n FROM alert");
		const journalEvenements = await get("SELECT count(*)::int AS n FROM journal");
		const archives = await get("SELECT count(*)::int AS n FROM event_archive");
		const regles = await get("SELECT count(*)::int AS n FROM detection_rule");
		let migrations: number | null = null;
		let derniereMigration: string | null = null;
		try {
			const r = await query<{ n: number; derniere: string | null }>(
				`SELECT (SELECT count(*)::int FROM schema_migrations) AS n,
				        (SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1) AS derniere`,
			);
			migrations = r.rows[0]?.n ?? null;
			derniereMigration = r.rows[0]?.derniere ?? null;
		} catch {
			// Requête schema_migrations en échec : non mesuré (null), pas 0.
			migrations = null;
			derniereMigration = null;
		}
		const domainesConnus = await get("SELECT count(*)::int AS n FROM org WHERE domain IS NOT NULL");
		const etat: EtatSysteme = {
			organisations,
			sources,
			sourcesActives,
			sourcesMuettes,
			evenements,
			evenements30j,
			indicateurs,
			alertes,
			journalEvenements,
			archives,
			regles,
			migrations,
			derniereMigration,
			domainesConnus,
		};
		// Les ruptures sont détectées avant de composer le dossier : une
		// détection qui échoue ne doit pas priver l'utilisateur du reste.
		// Détection en échec : on le dit, au lieu de laisser croire que les
		// trois détecteurs ont regardé.
		let ruptures: Awaited<ReturnType<typeof detecterRupturesDepuisBase>> | null = null;
		try {
			ruptures = await detecterRupturesDepuisBase();
		} catch {
			ruptures = null;
		}
		const dossier = construireDossier(etat, new Date().toISOString(), ruptures ?? []);
		if (ruptures === null) {
			dossier.sections.push({
				cle: "ruptures-indisponibles",
				titre: "Ruptures non mesurées",
				points: ["la détection des ruptures a échoué : aucune conclusion sur la semaine, ce n'est pas « aucune rupture »."],
			});
		}
		return { etat, dossier };
	});
}
