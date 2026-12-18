/**
 * Carte — one destination for the map, its timeline, the regional panel,
 * the graph, actor attributions and the organisation directory.
 *
 * The shell owns navigation and the URL; this workspace owns the three
 * internal panels (Carte, Graphe, Organisations) and the legacy sub-panels
 * (couverture, régional, concerné, attributions). Every data callback is
 * forwarded untouched: filtering, TLP-scoped results and offline snapshots
 * remain the shell's responsibility.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { SegmentedControl, SegmentedControlItem } from "@astryxdesign/core/SegmentedControl";
import Map3D from "../map/Map3D";
import MapTimeline from "../map/MapTimeline";
import MapLegend from "./MapLegend";
import NaView from "./NaView";
import CouvertureView from "./CouvertureView";
import AffectedView from "./AffectedView";
import type {
  ActorAttributionsResponse,
  AffectedReport,
  CouvertureResponse,
  Event,
  Graph,
  MapTimelineBucket,
  MapTimelineEvent,
  NaFil,
  NaOverview,
  Org,
} from "../api";
import type { FlowArc } from "../map/arcs";
import type { GraphEventInfo, GraphOrgInfo, GraphSourceInfo } from "../graph/graphModel";
import type { DirectoryUrlState } from "../url-state";
import "./map-workspace.css";

/** Panels addressable through `#/map?panel=…`; legacy routes land here. */
export type MapWorkspacePanel =
  | "carte"
  | "couverture"
  | "regional"
  | "affected";

type Basemap = "sat" | "plan";

export interface MapWorkspaceProps {
  orgs: Org[];
  events: Event[];
  loading: boolean;
  error: string | null;
  onRetry?: () => void;
  /** Arcs animés du flux direct, rendus par Map3D. */
  flows: FlowArc[];
  basemap: Basemap;
  onBasemapChange: (basemap: Basemap) => void;
  /** Timeline mensuelle : compteurs API + page de points géolocalisés. */
  mapBuckets: readonly MapTimelineBucket[];
  mapBucket: string;
  onMapBucketChange: (bucket: string) => void;
  mapEvents: MapTimelineEvent[];
  mapTotal: number;
  mapLoading: boolean;
  /** Filtre de famille du fil global ; la workspace ne le modifie pas. */
  family: string | null;
  onFamily: (family: string | null) => void;
  onOpenOrg: (orgId: number) => void;
  onOpenEvent: (eventId: string) => void;
  /** Panneau demandé par l'URL au montage (ou après une navigation). */
  initialPanel?: MapWorkspacePanel;
  /** Notifie le shell pour qu'il réécrive `#/map?panel=…`. */
  onPanelChange?: (panel: MapWorkspacePanel) => void;
  coverage: {
    data: CouvertureResponse | null;
    loading: boolean;
    error: string | null;
  };
  regional: {
    overview: NaOverview | null;
    fil: NaFil | null;
    dept: string | null;
    onSelectDept: (dept: string | null) => void;
    loading: boolean;
    error: string | null;
  };
  affected: {
    report: AffectedReport | null;
    loading: boolean;
    error: string | null;
    query: string;
    onQueryChange: (query: string) => void;
    onSubmit: (query: string) => void;
  };
}

const VALID_PANELS: readonly MapWorkspacePanel[] = [
  "carte", "couverture", "regional", "affected",
];


/** Map3D emits `org:<id>`; GraphView emits `org:`/`event:` prefixed ids. */
function selectNode(id: string | null, onOpenOrg: (id: number) => void, onOpenEvent: (id: string) => void) {
  if (!id) return;
  const separator = id.indexOf(":");
  if (separator < 0) return;
  const kind = id.slice(0, separator);
  const raw = id.slice(separator + 1);
  if (kind === "org" && /^\d+$/.test(raw)) onOpenOrg(Number(raw));
  else if (kind === "event" && raw) onOpenEvent(raw);
}

export default function MapWorkspace({
  orgs,
  events,
  loading,
  error,
  onRetry,
  flows,
  basemap,
  onBasemapChange,
  mapBuckets,
  mapBucket,
  onMapBucketChange,
  mapEvents,
  mapTotal,
  mapLoading,
  family,
  onFamily,
  onOpenOrg,
  onOpenEvent,
  initialPanel,
  onPanelChange,
  coverage,
  regional,
  affected,
}: MapWorkspaceProps) {
  const requestedPanel: MapWorkspacePanel = initialPanel && VALID_PANELS.includes(initialPanel) ? initialPanel : "carte";
  const [panel, setPanel] = useState<MapWorkspacePanel>(requestedPanel);

  // L'URL est la source de vérité : une navigation vers un lien ancien
  // (« couverture », « directory »…) déplace le panneau sans passer par un
  // clic local, et sans renvoyer d'événement au shell.
  useEffect(() => {
    setPanel((prev) => (prev === requestedPanel ? prev : requestedPanel));
  }, [requestedPanel]);

  const selectPanel = useCallback((next: MapWorkspacePanel) => {
    setPanel(next);
    onPanelChange?.(next);
  }, [onPanelChange]);

  const selectTab = useCallback((next: string) => {
    if (next === "carte") selectPanel("carte");
  }, [selectPanel]);

  const handleSelectMapOrg = useCallback((id: string) => {
    selectNode(id, onOpenOrg, onOpenEvent);
  }, [onOpenOrg, onOpenEvent]);

  const families = useMemo(() => [...new Set(events.map((event) => event.family).filter(Boolean))].sort(), [events]);
  const legendFamilies = useMemo(() => {
    const visible = family ? events.filter((event) => event.family === family) : events;
    return visible.map((event) => event.family);
  }, [events, family]);

  return (
    <section className="map-workspace" data-panel={panel} aria-label="Espace Carte">
      <header className="map-workspace__bar">
        <SegmentedControl
          label="Panneau de la Carte"
          size="sm"
          value="carte"
          onChange={selectTab}
        >
          <SegmentedControlItem value="carte" label="Carte" />
        </SegmentedControl>

        <div className="map-workspace__tools">
            <select
              className="map-workspace__family"
              aria-label="Filtrer la carte par famille"
              value={family ?? ""}
              onChange={(change) => onFamily(change.target.value || null)}
            >
              <option value="">Toutes les familles</option>
              {families.map((name) => (
                <option key={name} value={name}>{name}</option>
              ))}
            </select>
            <button
              type="button"
              className="map-workspace__search"
              aria-controls="map-workspace-side"
              aria-expanded={panel === "affected"}
              onClick={() => selectPanel(panel === "affected" ? "regional" : "affected")}
            >
              <span aria-hidden="true">⌕</span> Suis-je concerné ?
            </button>
            <div className="map-workspace__basemap" role="group" aria-label="Fond de carte">
              <button type="button" aria-pressed={basemap === "plan"} onClick={() => onBasemapChange("plan")}>
                plan
              </button>
              <button type="button" aria-pressed={basemap === "sat"} onClick={() => onBasemapChange("sat")}>
                satellite
              </button>
            </div>
        </div>

        <span className="map-workspace__status" role="status" aria-live="polite">
          {loading ? "chargement…" : error ? "données partielles" : null}
        </span>
      </header>

      <div className="map-workspace__carte">
          <div className="map-workspace__stage">
            <Map3D
              orgs={orgs}
              events={mapEvents}
              families={family ? [family] : undefined}
              flows={flows}
              live
              basemap={basemap}
              onSelect={handleSelectMapOrg}
              onSelectEvent={onOpenEvent}
            />
            <MapTimeline
              buckets={mapBuckets}
              selected={mapBucket}
              shown={mapEvents.length}
              total={mapTotal}
              loading={mapLoading}
              onSelect={onMapBucketChange}
            />
            <MapLegend families={legendFamilies} />
          </div>

          <aside className="map-workspace__side" id="map-workspace-side">
            <SegmentedControl
              label="Panneau régional"
              size="sm"
              value={panel === "affected" ? "affected" : panel === "couverture" ? "couverture" : "regional"}
              onChange={(next) => selectPanel(next === "affected" || next === "couverture" ? next : "regional")}
            >
              <SegmentedControlItem value="regional" label="Région" />
              <SegmentedControlItem value="couverture" label="Couverture" />
              <SegmentedControlItem value="affected" label="Concerné ?" />
            </SegmentedControl>

            {panel === "affected" ? (
              <AffectedView
                report={affected.report}
                loading={affected.loading}
                error={affected.error}
                query={affected.query}
                onQueryChange={affected.onQueryChange}
                onSubmit={affected.onSubmit}
              />
            ) : panel === "couverture" ? (
              <CouvertureView data={coverage.data} loading={coverage.loading} error={coverage.error} />
            ) : (
              <NaView
                orgs={orgs}
                overview={regional.overview}
                fil={regional.fil}
                loading={regional.loading}
                error={regional.error}
                dept={regional.dept}
                onSelectDept={regional.onSelectDept}
                onOpenOrg={onOpenOrg}
                onRetry={onRetry}
              />
            )}
          </aside>
        </div>
    </section>
  );
}
