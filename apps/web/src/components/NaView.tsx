/**
 * Vue Nouvelle-Aquitaine — la région entière sur un seul écran.
 *
 * Les douze départements listés côte à côte, avec le trou écrit en clair :
 * un département à zéro est une information, pas un espace vide.
 *
 * Le filtre département vit dans l'URL (`?naDept=33`) : la vue se partage.
 */
import { useMemo } from "react";
import type { NaOverview, NaFil, Org } from "../api";
import type { NaViewProps } from "../contracts";
import { EmptyState, LoadingSkeleton } from "./Skeleton";
import "./na.css";
import { Badge } from "@astryxdesign/core/Badge";
import departementsGeojson from "../map/departements-na.geojson";

const DEPTS = ["16", "17", "19", "23", "24", "33", "40", "47", "64", "79", "86", "87"] as const;

/**
 * Le module `*.geojson` est typé `any` : on déclare la forme attendue une fois,
 * ici, plutôt que de la deviner à chaque accès.
 */
type DeptFeature = { properties: { code: string; nom: string } };
const FEATURES_DEPT: readonly DeptFeature[] = departementsGeojson.features;

/** Nom lisible d'un département (le GeoJSON est la source, pas une liste en dur). */
const NOM_DEPT = new Map<string, string>(FEATURES_DEPT.map((f) => [f.properties.code, f.properties.nom]));

/** « 4 événements », « 1 événement » — jamais « 0 événement(s) ». */
function libelleEvenements(n: number): string {
  return n <= 1 ? `${n} événement` : `${n} événements`;
}

/** « 1 organisation touchée », « 3 organisations touchées ». */
function libelleOrganisationsTouchées(n: number): string {
  return `${n} organisation${n > 1 ? "s" : ""} touchée${n > 1 ? "s" : ""}`;
}

/**
 * « Dernière collecte il y a X » — calculé, jamais affirmé. Renvoie null si la
 * date est absente : on n'invente pas une fraîcheur.
 */
export function ilYA(iso: string | null): string | null {
  if (!iso) return null;
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return null;
  const minutes = Math.max(1, Math.round((Date.now() - t) / 60000));
  if (minutes < 60) return `dernière collecte il y a ${minutes} min`;
  const heures = Math.round(minutes / 60);
  if (heures < 24) return `dernière collecte il y a ${heures} h`;
  const jours = Math.round(heures / 24);
  return `dernière collecte il y a ${jours} j`;
}

/** Date lisible du fil : observée si elle existe, sinon collectée. */
function dateFil(e: { observedAt: string | null; collectedAt: string }): string {
  const d = e.observedAt ?? e.collectedAt;
  const t = new Date(d);
  return Number.isNaN(t.getTime()) ? d : t.toLocaleString("fr-FR", { dateStyle: "short", timeStyle: "short" });
}

/** Construit les agrégats par département depuis la liste d'organisations seule. */
export function overviewDepuisOrgs(orgs: Org[]): NaOverview {
  const parDept = new Map<string, { orgs: number; orgsAvecEvenement: number; evenements: number }>();
  for (const d of DEPTS) parDept.set(d, { orgs: 0, orgsAvecEvenement: 0, evenements: 0 });
  for (const o of orgs) {
    if (o.dept === null || o.dept === undefined) continue;
    const c = parDept.get(o.dept);
    if (!c) continue;
    c.orgs += 1;
    c.evenements += o.eventCount;
    if (o.eventCount > 0) c.orgsAvecEvenement += 1;
  }
  const depts = DEPTS.map((dept) => ({
    dept,
    ...(parDept.get(dept) as { orgs: number; orgsAvecEvenement: number; evenements: number }),
  }));
  return {
    depts,
    // Le calcul local ne sait rien de la collecte : null, pas une fraîcheur inventée.
    derniereCollecte: null,
    total: {
      orgs: depts.reduce((a, d) => a + d.orgs, 0),
      orgsAvecEvenement: depts.reduce((a, d) => a + d.orgsAvecEvenement, 0),
      evenements: depts.reduce((a, d) => a + d.evenements, 0),
      deptsSansEvenement: depts.filter((d) => d.evenements === 0).map((d) => d.dept),
    },
  };
}

export default function NaView({ orgs, overview, fil, loading, error, dept, onSelectDept, onOpenOrg, onRetry }: NaViewProps) {
  const compteParDept = useMemo(() => {
    const source = overview ?? overviewDepuisOrgs(orgs);
    return new Map(
      source.depts.map((d) => [
        d.dept,
        { evenements: d.evenements, orgs: d.orgs, orgsAvecEvenement: d.orgsAvecEvenement },
      ]),
    );
  }, [overview, orgs]);

  const total = overview?.total ?? overviewDepuisOrgs(orgs).total;
  const nomDept = dept ? (NOM_DEPT.get(dept) ?? dept) : null;

  const nbDepartements = compteParDept.size;
  const libelleDepartements = nbDepartements > 0 ? `${nbDepartements} départements` : "Départements";

  /** Organisations du département sélectionné, touchées d'abord. */
  const orgsDept = useMemo(() => {
    if (!dept) return [];
    return orgs
      .filter((o) => o.dept === dept)
      .sort(
        (a, b) =>
          b.eventCount - a.eventCount || a.name.localeCompare(b.name),
      );
  }, [orgs, dept]);
  const orgsDeptTouchees = orgsDept.filter((o) => o.eventCount > 0);
  const evtsDept = dept ? (compteParDept.get(dept)?.evenements ?? 0) : 0;

  if (loading && !overview && orgs.length === 0) {
    return (
      <section className="na-view">
        <LoadingSkeleton label="Chargement du référentiel Nouvelle-Aquitaine…" />
      </section>
    );
  }

  return (
    <section className="na-view">
      <header className="na-header">
        <h2>Nouvelle-Aquitaine</h2>
        <Badge label={libelleDepartements} className="na-badge" />
        <p className="na-totaux" role="status" aria-live="polite">
          {total.orgs.toLocaleString("fr-FR")} organisations · {libelleOrganisationsTouchées(total.orgsAvecEvenement)} · {libelleEvenements(total.evenements)}
          {total.deptsSansEvenement.length > 0 && (
            <>
              {" · "}départements à zéro : <strong>{total.deptsSansEvenement.join(", ")}</strong>
            </>
          )}
        </p>
        {ilYA(overview?.derniereCollecte ?? null) && (
          <p className="na-fraicheur" data-testid="na-fraicheur">
            {ilYA(overview?.derniereCollecte ?? null)}
          </p>
        )}
        {error && <p className="na-erreur">{error}</p>}
        {dept && (
          <button type="button" className="na-reset" onClick={() => onSelectDept(null)}>
            ← toute la région (filtre actuel : {nomDept})
          </button>
        )}
      </header>

      <div className="na-corps">

        <div className="na-panneau">
          <h3>{dept ? `${nomDept} (${dept})` : `Les ${libelleDepartements.toLowerCase()}`}</h3>
          <ul className="na-liste">
            {[...compteParDept.entries()].map(([code, c]) => {
              const actif = dept === code;
              return (
                <li key={code}>
                  <button
                    type="button"
                    className={`na-ligne${actif ? " na-ligne-actif" : ""}`}
                    data-dept={code}
                    aria-current={actif ? "true" : undefined}
                    onClick={() => onSelectDept(actif ? null : code)}
                  >
                    <span className="na-ligne-nom">
                      {NOM_DEPT.get(code) ?? code} ({code})
                    </span>
                    <span className="na-ligne-compte">
                      {libelleEvenements(c.evenements)}
                      {" · "}
                      {libelleOrganisationsTouchées(c.orgsAvecEvenement)}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
          {dept !== null && (
            <>
              {evtsDept === 0 && (
                <div data-testid="na-vide-dept">
                  <EmptyState
                    className="na-vide"
                    message={`Aucun événement sur ce département. ${compteParDept.get(dept)?.orgs.toLocaleString("fr-FR")} organisations au référentiel, aucune organisation touchée à ce jour — le trou est affiché, pas caché.`}
                    actionLabel={onRetry ? "Recharger la région" : "Voir toute la région"}
                    onAction={onRetry ?? (() => onSelectDept(null))}
                  />
                </div>
              )}
              {fil && fil.dept === dept && fil.events.length > 0 && (
                <>
                  <p className="na-note">Fil des événements (50 derniers) :</p>
                  <ul className="na-fil" data-testid="na-fil">
                    {fil.events.map((e) => (
                      <li key={e.id} className="na-fil-ligne">
                        <span className="na-fil-date">{dateFil(e)}</span>
                        <span className="na-fil-titre">{e.title}</span>
                        <span className="na-fil-meta">
                          {e.family} · source {e.source}
                          {e.orgName ? " · " : ""}
                        </span>
                        {e.orgName && (
                          <button
                            type="button"
                            className="na-ligne-org-bouton"
                            data-org={e.orgId}
                            onClick={() => onOpenOrg(e.orgId)}
                          >
                            {e.orgName}
                          </button>
                        )}
                      </li>
                    ))}
                  </ul>
                </>
              )}
              {orgsDeptTouchees.length > 0 ? (
                <>
                  <p className="na-note">
                    {libelleOrganisationsTouchées(orgsDeptTouchees.length)} sur{" "}
                    {orgsDept.length.toLocaleString("fr-FR")} organisations du référentiel :
                  </p>
                  <ul className="na-liste">
                    {orgsDeptTouchees.map((o) => (
                      <li key={o.id}>
                        <button
                          type="button"
                          className="na-ligne na-ligne-org"
                          data-org={o.id}
                          onClick={() => onOpenOrg(o.id)}
                        >
                          <span className="na-ligne-nom">{o.name}</span>
                          <span className="na-ligne-compte">
                            {libelleEvenements(o.eventCount)}
                            {o.city ? ` · ${o.city}` : ""}
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                </>
              ) : (
                evtsDept > 0 && (
                  <EmptyState
                    className="na-vide"
                    message="Des événements régionaux concernent ce département sans être rattachés à une organisation du référentiel — voir le fil « toute la région »."
                    actionLabel="Voir toute la région"
                    onAction={() => onSelectDept(null)}
                  />
                )
              )}
            </>
          )}
        </div>
      </div>
    </section>
  );
}
