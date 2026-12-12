-- 252 : réparer la synchronisation de l'export public sur les bases déjà migrées.
--
-- Constat mesuré sur la base `radar` : `event_public_tlp_export_sync()` y
-- contient encore `INSERT INTO export_public_event (event_id)`, alors que
-- `export_public_event.source_url`, `at`, `collected_at` et `license` sont
-- NOT NULL depuis migrate-200-export-public-provenance. Toute insertion d'un
-- événement TLP:CLEAR échoue donc (23502), et `refresh_export_public_event()`
-- avec elle.
--
-- Cause : le corps des deux fonctions a été corrigé dans
-- migrate-200-export-public-tlp.sql APRÈS que ce fichier a été appliqué.
-- Une migration déjà exécutée n'est jamais rejouée : le correctif n'a jamais
-- atteint les bases existantes (une base neuve, elle, part du fichier actuel,
-- d'où des tests verts en CI et une base vive cassée).
--
-- Règle : ne jamais éditer une migration appliquée ; ce fichier rejoue les
-- définitions corrigées. Idempotent (CREATE OR REPLACE + DROP/CREATE trigger).

CREATE OR REPLACE FUNCTION public.event_public_tlp_export_sync()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF public.tlp_public_clear(NEW.evidence, NEW.tlp) THEN
    -- La provenance accompagne la publication : la table l'exige (colonnes
    -- NOT NULL posées par migrate-200-export-public-provenance).
    INSERT INTO public.export_public_event (event_id, source_url, at, collected_at, license)
    SELECT e.id, COALESCE(NULLIF(btrim(e.source_url), ''), s.url, 'source inconnue'),
       COALESCE(e.at, e.observed_at, e.created_at, now()),
       COALESCE(e.collected_at, e.at, e.observed_at, e.created_at, now()),
       COALESCE(NULLIF(btrim(s.license), ''), 'faits publics - réutilisation avec attribution (licence MIT de la compilation)')
      FROM public.event e
      LEFT JOIN public.source s ON s.id = e.source_id
     WHERE e.id = NEW.id
    ON CONFLICT (event_id) DO NOTHING;
  ELSE
    DELETE FROM public.export_public_event WHERE event_id = NEW.id;
  END IF;
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS event_public_tlp_export_sync ON public.event;
CREATE TRIGGER event_public_tlp_export_sync
  AFTER INSERT OR UPDATE OF evidence, tlp ON public.event
  FOR EACH ROW EXECUTE FUNCTION public.event_public_tlp_export_sync();

CREATE OR REPLACE FUNCTION public.refresh_export_public_event()
RETURNS integer LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM public.export_public_event x
   USING public.event e
   WHERE e.id = x.event_id
     AND NOT public.tlp_public_clear(e.evidence, e.tlp);

  INSERT INTO public.export_public_event (event_id, source_url, at, collected_at, license)
  SELECT e.id, COALESCE(NULLIF(btrim(e.source_url), ''), s.url, 'source inconnue'),
       COALESCE(e.at, e.observed_at, e.created_at, now()),
       COALESCE(e.collected_at, e.at, e.observed_at, e.created_at, now()),
       COALESCE(NULLIF(btrim(s.license), ''), 'faits publics - réutilisation avec attribution (licence MIT de la compilation)')
    FROM public.event e
    LEFT JOIN public.source s ON s.id = e.source_id
   WHERE public.tlp_public_clear(e.evidence, e.tlp)
  ON CONFLICT (event_id) DO NOTHING;

  RETURN (SELECT count(*)::int FROM public.export_public_event);
END $$;

-- Rejoue la publication manquante avec la définition réparée.
SELECT public.refresh_export_public_event();
