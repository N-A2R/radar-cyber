/**
 * Contrôle d'export unique du shell, alimenté par l'écran monté.
 * Les écrans publient leurs lignes via `useScreenExport` ; le rail lit le
 * registre, ainsi chaque écran offre les deux mêmes formats sans doublon d'UI.
 */
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import {
  downloadBlob, exportFilename, EXPORT_TITLES, prepareRows, toCsv, toPdfBlob, workspaceFor,
  type DataRow, type ExportFormat,
} from "../export";
import { DropdownMenu } from "@astryxdesign/core/DropdownMenu";
import { Card } from "@astryxdesign/core/Card";

type Snapshot = { view: string; title: string; rows: DataRow[] };
type Publish = (snapshot: Snapshot | null, owner?: Snapshot) => void;
const PublishContext = createContext<Publish | null>(null);
const SnapshotContext = createContext<Snapshot | null>(null);

export function ExportProvider({ children }: { children: ReactNode }) {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const publish = useCallback<Publish>((s, owner) => {
    setSnapshot((prev) => (s === null && owner ? (prev === owner ? null : prev) : s));
  }, []);
  return (
    <PublishContext.Provider value={publish}>
      <SnapshotContext.Provider value={snapshot}>{children}</SnapshotContext.Provider>
    </PublishContext.Provider>
  );
}

/**
 * Publish the data a screen actually displays. The signature keeps a stable
 * effect dependency even when a parent rebuilds its row array on each render.
 */
export function useScreenExport(
  view: string,
  rows: DataRow[],
  enabled = true,
  title: string = EXPORT_TITLES[workspaceFor(view)],
): void {
  const publish = useContext(PublishContext);
  const latest = useRef(rows);
  latest.current = rows;
  const signature = JSON.stringify(enabled ? rows : []);
  useEffect(() => {
    const mine: Snapshot = { view, title, rows: latest.current };
    if (enabled && publish) publish(mine);
    return () => publish?.(null, mine);
  }, [publish, view, title, enabled, signature]);
}

export default function ExportMenu() {
  const snapshot = useContext(SnapshotContext);
  const [status, setStatus] = useState<string | null>(null);

  const save = (format: ExportFormat) => {
    if (!snapshot) {
      setStatus("Aucune donnée d'écran disponible pour l'instant.");
      return;
    }
    const destination = workspaceFor(snapshot.view);
    const rows = prepareRows(destination, snapshot.rows);
    const filename = exportFilename(destination, format);
    if (format === "csv") {
      downloadBlob(new Blob([toCsv(destination, rows)], { type: "text/csv;charset=utf-8" }), filename);
    } else {
      downloadBlob(toPdfBlob(destination, snapshot.title, rows), filename);
    }
    setStatus(`${filename} — ${rows.length} ${rows.length > 1 ? "lignes" : "ligne"}`);
  };

  return (
    <Card variant="transparent" padding={0} className="export" role="group" aria-label="Exporter l'écran courant">
      <DropdownMenu
        button={{ label: "Exporter", className: "export__format" }}
        items={[
          { label: "CSV", onClick: () => save("csv") },
          { label: "PDF", onClick: () => save("pdf") },
        ]}
      />
      {status ? <span className="export__status" role="status">{status}</span> : null}
    </Card>
  );
}
