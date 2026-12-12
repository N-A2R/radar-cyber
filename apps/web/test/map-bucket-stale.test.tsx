// @vitest-environment jsdom
/**
 * Bucket de carte périmé : changer de bucket ne doit jamais laisser les
 * événements de l'ancien bucket affichés sous le nouveau, même pendant le
 * chargement ou si celui-ci échoue. Un rechargement du même bucket qui
 * échoue conserve en revanche l'état déjà chargé, et un succès vide pose
 * un état vide.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "../src/App";

vi.mock("../src/components/MapWorkspace", () => ({
  default: (props: {
    mapBucket: string;
    mapEvents: { id: string }[];
    mapTotal: number;
    onMapBucketChange: (bucket: string) => void;
    onRetry: () => void;
  }) => (
    <div
      data-testid="workspace"
      data-bucket={props.mapBucket}
      data-events={props.mapEvents.map((e) => e.id).join(",")}
      data-total={String(props.mapTotal)}
    >
      <button type="button" data-testid="bucket-b" onClick={() => props.onMapBucketChange("2026-11")}>B</button>
      <button type="button" data-testid="bucket-c" onClick={() => props.onMapBucketChange("2026-12")}>C</button>
      <button type="button" data-testid="retry" onClick={props.onRetry}>Retry</button>
    </div>
  ),
}));
vi.mock("../src/components/ActionWorkspace", () => ({ default: () => <div data-testid="workspace-action" /> }));
vi.mock("../src/components/SourcesWorkspace", () => ({ default: () => <div data-testid="workspace-sources" /> }));
vi.mock("../src/components/JournalWorkspace", () => ({ default: () => <div data-testid="workspace-journal" /> }));

const testGlobals = globalThis as unknown as Record<string, unknown>;
testGlobals.IS_REACT_ACT_ENVIRONMENT = true;

class FakeEventSource {
  addEventListener() {}
  close() {}
}

type ReponseSimulee = { ok: boolean; status: number; json: () => Promise<unknown> };
function json(corps: unknown): ReponseSimulee {
  return { ok: true, status: 200, json: async () => corps };
}
const introuvable: ReponseSimulee = { ok: false, status: 404, json: async () => ({}) };

async function tour(): Promise<void> {
  await act(async () => { await Promise.resolve(); });
}

let host: HTMLDivElement;
let root: Root | undefined;
// Mode du bucket B piloté par le test : requête en attente, succès ou 404
// (404 = définitif, ni rejoué ni servi depuis le cache hors-ligne).
let modeB: "pending" | "success" | "404" = "pending";
let gateB: { promise: Promise<ReponseSimulee>; resolve: (reponse: ReponseSimulee) => void } | null = null;
let appelsB = 0;

function workspace(): HTMLElement {
  const found = host.querySelector<HTMLElement>('[data-testid="workspace"]');
  expect(found, "panneau carte monté").toBeTruthy();
  return found!;
}

async function attendre(predicat: () => boolean, message: string): Promise<void> {
  for (let i = 0; i < 60 && !predicat(); i += 1) await tour();
  expect(predicat(), message).toBe(true);
}

async function cliquer(testId: string): Promise<void> {
  const bouton = host.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`);
  expect(bouton, `bouton ${testId}`).toBeTruthy();
  await act(async () => { bouton!.click(); });
}

beforeEach(() => {
  modeB = "pending";
  gateB = null;
  appelsB = 0;
  localStorage.setItem("radar_token", "jeton-de-test");
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", vi.fn(async (input: unknown) => {
    const url = String(input);
    if (url.includes("/api/map/timeline/buckets")) {
      return json({
        buckets: [
          { key: "2026-11", from: "2026-11-01", to: "2026-12-01", count: 1 },
          { key: "2026-12", from: "2026-12-01", to: "2027-01-01", count: 0 },
        ],
      });
    }
    if (url.includes("/api/map/timeline/events")) {
      if (url.includes("bucket=2026-11")) {
        appelsB += 1;
        if (modeB === "pending") {
          gateB = Promise.withResolvers<ReponseSimulee>();
          return gateB.promise;
        }
        if (modeB === "404") return introuvable;
        return json({ events: [{ id: "evt-b" }], total: 1 });
      }
      if (url.includes("bucket=2026-12")) return json({ events: [], total: 0 });
      return json({ events: [{ id: "evt-all" }], total: 1 });
    }
    // Tout le reste du shell est hors sujet : 404 définitif, jamais rejoué.
    return introuvable;
  }));
});

afterEach(async () => {
  gateB?.resolve(introuvable);
  await act(async () => { root?.unmount(); });
  root = undefined;
  host?.remove();
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe("bucket de carte", () => {
  it("vide l'ancien bucket dès le changement, garde le succès vide et conserve le même bucket en échec de rechargement", async () => {
    window.location.hash = "#/map";
    host = document.createElement("div");
    document.body.appendChild(host);
    await act(async () => {
      root = createRoot(host);
      root.render(<App />);
    });
    await attendre(() => workspace().dataset.events === "evt-all", "bucket initial chargé");
    expect(workspace().dataset.bucket).toBe("all");
    expect(workspace().dataset.total).toBe("1");

    // Changement vers B pendant que sa requête est encore en attente :
    // les événements de « all » ne doivent plus être affichés sous B.
    await cliquer("bucket-b");
    await attendre(() => workspace().dataset.bucket === "2026-11", "bucket B sélectionné");
    expect(workspace().dataset.events).toBe("");
    expect(workspace().dataset.total).toBe("0");

    // L'échec de B ne ressuscite pas l'ancien état.
    expect(gateB, "requête B en attente").toBeTruthy();
    await act(async () => { gateB?.resolve(introuvable); });
    gateB = null;
    for (let i = 0; i < 10; i += 1) await tour();
    expect(workspace().dataset.events).toBe("");
    expect(workspace().dataset.total).toBe("0");

    // Même bucket, rechargement réussi : l'état de B est posé.
    modeB = "success";
    await cliquer("retry");
    await attendre(() => workspace().dataset.events === "evt-b", "bucket B rechargé avec succès");
    expect(workspace().dataset.total).toBe("1");

    // Même bucket, rechargement en échec : l'état chargé est conservé.
    modeB = "404";
    const avant = appelsB;
    await cliquer("retry");
    await attendre(() => appelsB > avant, "rechargement de B tenté");
    for (let i = 0; i < 10; i += 1) await tour();
    expect(workspace().dataset.events).toBe("evt-b");
    expect(workspace().dataset.total).toBe("1");

    // Succès vide d'un autre bucket : l'état vide est bien posé.
    await cliquer("bucket-c");
    await attendre(() => workspace().dataset.bucket === "2026-12", "bucket C sélectionné");
    for (let i = 0; i < 10; i += 1) await tour();
    expect(workspace().dataset.events).toBe("");
    expect(workspace().dataset.total).toBe("0");
  }, 20_000);
});
