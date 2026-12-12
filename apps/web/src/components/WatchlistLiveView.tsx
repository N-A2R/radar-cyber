import { useCallback, useEffect, useRef, useState } from "react";
import type { LiveAlert, WatchlistDetail, WatchlistSummary } from "../api";
import { api } from "../api";
import { downloadBlob } from "../export";
import { Button } from "@astryxdesign/core/Button";
import { connectLiveAlerts, formatAgo } from "./LiveAlerts";
import {
  WATCHLIST_ALERT_LIMIT,
  addWatchlistAlert,
  alertToRow,
  mergeWatchlistAlerts,
  orgRefMap,
  toWatchlistCsv,
  toWatchlistJson,
  watchedOrgIds,
  watchlistExportFilename,
  type WatchlistAlertRow,
} from "./watchlist-live";
import "./watchlist-live.css";

/**
 * Vue « veille en direct » : les alertes du flux SSE existant (`event: alert`,
 * même canal que le bandeau) sont filtrées sur les organisations d'une liste de
 * veille, sans rechargement. L'export CSV/JSON télécharge les alertes de la
 * session affichée, rien de plus.
 *
 * Les alertes ne portent qu'un `org_id` : seuls les éléments `kind: "org"`
 * filtrent le flux. Les secteurs et technologies déclarés sont affichés mais ne
 * peuvent pas filtrer une alerte qui ne les nomme pas.
 */

const KIND_LABEL: Record<string, string> = {
  org: "organisation",
  secteur: "secteur",
  technologie: "technologie",
};

export default function WatchlistLiveView({
  slug: initialSlug,
  limit = WATCHLIST_ALERT_LIMIT,
}: {
  /** Liste à ouvrir ; par défaut la première renvoyée par l'API. */
  slug?: string;
  /** Plafond d'alertes gardées (vue et export). */
  limit?: number;
}) {
  const [lists, setLists] = useState<WatchlistSummary[] | null>(null);
  const [slug, setSlug] = useState<string | null>(initialSlug ?? null);
  const [detail, setDetail] = useState<WatchlistDetail | null>(null);
  const [rows, setRows] = useState<WatchlistAlertRow[]>([]);
  const [connected, setConnected] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);

  // Le flux est abonné une seule fois : la sélection change le filtre, pas la connexion.
  const watchedRef = useRef<Set<number>>(new Set());
  const refsRef = useRef<Map<number, string>>(new Map());

  useEffect(() => {
    const ctrl = new AbortController();
    setLoading(true);
    setError(null);
    api.watchlists(ctrl.signal)
      .then((response) => {
        setLists(response.watchlists);
        setSlug((prev) => (prev && response.watchlists.some((w) => w.slug === prev)
          ? prev
          : response.watchlists[0]?.slug ?? null));
      })
      .catch((err: unknown) => {
        if (!ctrl.signal.aborted) setError(err instanceof Error ? err.message : "erreur inconnue");
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setLoading(false);
      });
    return () => ctrl.abort();
  }, [reload]);

  useEffect(() => {
    watchedRef.current = detail ? watchedOrgIds(detail.items) : new Set();
    refsRef.current = detail ? orgRefMap(detail.items) : new Map();
  }, [detail]);

  useEffect(() => {
    const stream = connectLiveAlerts({
      onConnection: setConnected,
      onAlert: (alert: LiveAlert) => {
        if (alert.org_id === null || !watchedRef.current.has(alert.org_id)) return;
        setRows((prev) => addWatchlistAlert(prev, alertToRow(alert, refsRef.current), limit));
      },
    });
    return () => stream.close();
  }, [limit]);

  useEffect(() => {
    if (!slug) {
      setDetail(null);
      setRows([]);
      return;
    }
    const ctrl = new AbortController();
    setLoading(true);
    setError(null);
    setDetail(null);
    setRows([]);
    (async () => {
      const next = await api.watchlist(slug, ctrl.signal);
      if (ctrl.signal.aborted) return;
      setDetail(next);
      const ids = watchedOrgIds(next.items);
      const refs = orgRefMap(next.items);
      const alerts = await api.alerts({ limit: 500 });
      if (ctrl.signal.aborted) return;
      const initial = alerts
        .filter((alert) => alert.org_id !== null && ids.has(alert.org_id))
        .map((alert) => alertToRow(alert, refs));
      // Les alertes SSE arrivées pendant le chargement REST sont conservées.
      setRows((prev) => mergeWatchlistAlerts(initial, prev, limit));
    })()
      .catch((err: unknown) => {
        if (!ctrl.signal.aborted) setError(err instanceof Error ? err.message : "erreur inconnue");
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setLoading(false);
      });
    return () => ctrl.abort();
  }, [slug, reload, limit]);

  const exportRows = useCallback((format: "csv" | "json") => {
    if (!rows.length) return;
    const name = watchlistExportFilename(detail?.slug ?? slug ?? "veille", format);
    if (format === "csv") {
      // BOM : Excel lit sinon les accents en mauvais encodage.
      downloadBlob(new Blob(["\ufeff", toWatchlistCsv(rows)], { type: "text/csv;charset=utf-8" }), name);
    } else {
      downloadBlob(new Blob([toWatchlistJson(rows)], { type: "application/json" }), name);
    }
  }, [rows, detail, slug]);

  const orgItems = detail?.items.filter((item) => item.kind === "org") ?? [];
  const otherItems = detail?.items.filter((item) => item.kind !== "org") ?? [];

  return (
    <section className="watchlist-live" data-testid="watchlist-live">
      <header className="watchlist-live__head">
        <h2 className="watchlist-live__title">Veille en direct</h2>
        <span
          className="watchlist-live__conn"
          data-connected={connected ? "true" : "false"}
          title="Flux SSE /api/stream"
        >
          <span className="watchlist-live__dot" aria-hidden="true" />
          {connected ? "flux connecté" : "flux interrompu"}
        </span>
        <span className="watchlist-live__count">{rows.length} alerte{rows.length > 1 ? "s" : ""}</span>
        {lists && lists.length > 1 ? (
          <label className="watchlist-live__pick">
            <span>Liste</span>
            <select value={slug ?? ""} onChange={(event) => setSlug(event.target.value)}>
              {lists.map((list) => (
                <option key={list.slug} value={list.slug}>{list.name}</option>
              ))}
            </select>
          </label>
        ) : null}
        <nav className="watchlist-live__actions" aria-label="Exports de la veille">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            isDisabled={!rows.length}
            label="Exporter les alertes en CSV"
            onClick={() => exportRows("csv")}
          >
            Exporter CSV
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            isDisabled={!rows.length}
            label="Exporter les alertes en JSON"
            onClick={() => exportRows("json")}
          >
            Exporter JSON
          </Button>
        </nav>
      </header>

      {error ? (
        <aside className="watchlist-live__note" role="alert">
          <span>{error}</span>
          <Button type="button" variant="ghost" size="sm" label="Réessayer" onClick={() => setReload((n) => n + 1)}>
            Réessayer
          </Button>
        </aside>
      ) : loading && !detail ? (
        <p className="watchlist-live__note">Chargement de la veille…</p>
      ) : !lists || lists.length === 0 ? (
        <p className="watchlist-live__note">Aucune liste de veille déclarée.</p>
      ) : detail ? (
        <>
          <p className="watchlist-live__orgs">
            <span className="watchlist-live__label">Suivi :</span>
            {orgItems.length === 0 ? (
              <span className="watchlist-live__muted">aucune organisation suivie</span>
            ) : (
              orgItems.map((item) => (
                <span key={item.id} className="watchlist-live__chip" title={`organisation #${item.orgId}`}>
                  {item.ref}
                </span>
              ))
            )}
            {otherItems.map((item) => (
              <span
                key={item.id}
                className="watchlist-live__chip watchlist-live__chip--weak"
                title="Une alerte ne nomme qu'une organisation : ce sujet ne filtre pas le flux"
              >
                {KIND_LABEL[item.kind] ?? item.kind} : {item.ref}
              </span>
            ))}
          </p>

          {rows.length === 0 ? (
            <p className="watchlist-live__note">
              Aucune alerte pour les organisations suivies. Une alerte d'une org suivie apparaîtra ici sans rechargement.
            </p>
          ) : (
            <ul className="watchlist-live__list" aria-label="Alertes de la veille" aria-live="polite">
              {rows.map((row) => (
                <li key={row.id} className="watchlist-live__row" data-level={String(row.severity)}>
                  <span className="watchlist-live__sev">S{row.severity}</span>
                  <span className="watchlist-live__row-title">{row.title}</span>
                  <span className="watchlist-live__row-meta">
                    {row.orgRef ?? (row.orgId !== null ? `organisation #${row.orgId}` : row.ruleId)}
                    {" · "}
                    {formatAgo(row.createdAt)}
                    {" · "}
                    {row.status}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </>
      ) : null}
    </section>
  );
}
