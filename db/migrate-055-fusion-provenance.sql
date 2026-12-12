-- 055 — Fusion des deux tables de provenance d'enrichissement (054 → 049).
--
-- Mesure sur la base locale (port 5433) avant fusion : `org_enrichissement`
-- (049) contient 454 919 lignes, `org_enrichment` (054) en contient 0.
-- La table 049 est la seule lue et écrite par les ~30 scripts du référentiel
-- (`ON CONFLICT (org_id, champ)`, valeur texte) ; la table 054 n'était écrite
-- que par le pipeline d'enrichissement, qui la recopiait ensuite vers 049
-- (`mirrorerProvenance`) : double écriture pour un même fait, avec un
-- vocabulaire divergent (`domain` contre `domaine`, valeur jsonb contre
-- texte, `details` contre `preuve`). Cette migration fait de 049 la table
-- unique : le pipeline y écrit directement, la copie ci-dessous récupère
-- les éventuelles lignes 054 résiduelles, puis 054 est supprimée.
--
-- Correspondances : `domain` → `domaine` ; valeur jsonb → texte (chaîne JSON
-- → contenu, objet → clé métier du champ, `geo` → « lat,lon ») ;
-- `details` → `preuve` (avec l'alias `statut` issu de `codeHttp` que lisent
-- les scripts de collecte sur 049) ; `verifie_le` → `verifie_at` ;
-- `confiance` numeric → real. En conflit, la ligne de meilleure confiance
-- gagne (garde stricte `<`, comme l'upsert applicatif).
--
-- Idempotent : le CHECK est redéposé à l'identique, la copie est gardée par
-- `to_regclass` et la table 054 n'est supprimée que si elle existe encore.
-- Un second passage ne fait donc rien.

-- 1) Élargi le CHECK de 049 pour accepter `secteur` (le pipeline le produisait
--    déjà via 054, sans ligne équivalente dans 049). Le constraint est
--    retrouvé par son périmètre plutôt que par son nom, généré par Postgres.
DO $$
DECLARE
	r record;
BEGIN
	FOR r IN
		SELECT con.conname
		FROM pg_constraint con
		WHERE con.conrelid = 'org_enrichissement'::regclass
		  AND con.contype = 'c'
		  AND pg_get_constraintdef(con.oid) ILIKE '%champ%'
	LOOP
		EXECUTE format('ALTER TABLE org_enrichissement DROP CONSTRAINT %I', r.conname);
	END LOOP;
END $$;

ALTER TABLE org_enrichissement
	ADD CONSTRAINT org_enrichissement_champ_check
	CHECK (champ IN ('domaine', 'siren', 'code_postal', 'geo', 'secteur'));

-- 2) Copie les lignes 054 vers 049, puis supprime 054.
DO $$
BEGIN
	IF to_regclass('org_enrichment') IS NOT NULL THEN
		INSERT INTO org_enrichissement (org_id, champ, valeur, source, confiance, preuve, verifie_at)
		SELECT c.org_id,
		       c.champ,
		       c.valeur,
		       c.source,
		       c.confiance,
		       c.preuve,
		       c.verifie_at
		FROM (
			SELECT e.org_id,
			       CASE e.champ WHEN 'domain' THEN 'domaine' ELSE e.champ END AS champ,
			       CASE
			         WHEN jsonb_typeof(e.valeur) = 'string' THEN e.valeur #>> '{}'
			         WHEN e.champ = 'geo' THEN (e.valeur ->> 'lat') || ',' || (e.valeur ->> 'lon')
			         WHEN e.champ = 'domain' THEN coalesce(e.valeur ->> 'domaine', e.valeur ->> 'domain')
			         WHEN e.champ = 'siren' THEN e.valeur ->> 'siren'
			         WHEN e.champ = 'secteur' THEN e.valeur ->> 'secteur'
			       END AS valeur,
			       e.source,
			       e.confiance::real AS confiance,
			       CASE
			         WHEN jsonb_typeof(e.details -> 'codeHttp') = 'number'
			           THEN e.details || jsonb_build_object('statut', e.details -> 'codeHttp')
			         ELSE e.details
			       END AS preuve,
			       e.verifie_le AS verifie_at
			FROM org_enrichment e
		) c
		WHERE c.valeur IS NOT NULL AND btrim(c.valeur) <> ''
		ON CONFLICT (org_id, champ) DO UPDATE
		  SET valeur = EXCLUDED.valeur,
		      source = EXCLUDED.source,
		      confiance = EXCLUDED.confiance,
		      preuve = EXCLUDED.preuve,
		      verifie_at = EXCLUDED.verifie_at
		  WHERE org_enrichissement.confiance < EXCLUDED.confiance;

		DROP TABLE org_enrichment;
	END IF;
END $$;
