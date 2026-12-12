// @vitest-environment jsdom
/**
 * PR #1032 : changer de bucket puis échouer à charger ses événements ne doit
 * jamais laisser les événements de l'ancien bucket affichés comme ceux du
 * nouveau. Pendant le chargement du nouveau bucket, la timeline affiche
 * donc « showing 0 » et non le total de l'ancien bucket.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import App from "../src/App";

vi.mock("../src/map/Map3D", () => ({
  default: () => <div role="img" aria-label="Carte territoriale" />,
}));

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

async function tour(): Promise<void> {
  await act(async () => { await Promise.resolve(); });
}

beforeAll(async () => {
  // Préchargement du chunk paresseux (même patron que portee-refresh.test.tsx) :
  // évite que le test mesure la transformation Vite au lieu du comportement.
  await import("../src/components/MapWorkspace");
});

describe("bucket cartographique", () => {
  let host: HTMLDivElement;
  let root: Root | undefined;

  afterEach(async () => {
    await act(async () => { root?.unmount(); });
    host.remove();
    localStorage.clear();
    vi.unstubAllGlobals();
  });

  it("vide les événements de l'ancien bucket dès le changement, avant l'échec du nouveau", async () => {
    window.location.hash = "#/map";
    localStorage.setItem("radar_token", "jeton-de-test");
    vi.stubGlobal("EventSource", FakeEventSource);
    // Le bucket 2026-11 reste en vol : l'ancien bucket ne doit plus s'afficher.
    const novembre = Promise.withResolvers<ReponseSimulee>();
    const promesseNovembre = novembre.promise;
    vi.stubGlobal("fetch", vi.fn(async (input: unknown) => {
      const url = String(input);
      if (url.includes("/map/timeline/buckets")) {
        return json({
          buckets: [
            { key: "2026-10", from: "2026-10-01", to: "2026-11-01", count: 3 },
            { key: "2026-11", from: "2026-11-01", to: "2026-12-01", count: 5 },
          ],
        });
      }
      if (url.includes("/map/timeline/events?bucket=2026-11")) return promesseNovembre;
      if (url.includes("/map/timeline/events")) {
        return json({ events: [{ id: "ancien", lat: 48.85, lon: 2.35 }], total: 1 });
      }
      if (url.includes("/api/events")) return json([]);
      if (url.includes("/api/orgs")) return json([]);
      if (url.includes("/api/flows")) return json({ arcs: [] });
      if (url.includes("/api/graph")) return json({ nodes: [], links: [] });
      if (url.includes("/api/stats")) {
        return json({ orgs: 0, events: 0, indicators: 0, sources: { total: 0, active: 0, ok: 0, err: 0 }, byFamily: [], byAssertion: [] });
      }
      if (url.includes("/api/today")) {
        return json({ compteurs: { evenements24h: 0, organisations7j: 0, derniereCollecte: null }, evenements: [] });
      }
      return { ok: false, status: 503, json: async () => ({}) };
    }));

    host = document.createElement("div");
    document.body.appendChild(host);
    await act(async () => {
      root = createRoot(host);
      root.render(<App />);
    });
    const statut = () => host.querySelector(".map-timeline__status")?.textContent ?? "";
    for (let i = 0; i < 30 && !statut().includes("1 events"); i += 1) await tour();
    expect(statut()).toContain("All dates");

    const boutonNovembre = [...host.querySelectorAll<HTMLButtonElement>(".map-timeline__bar-button")]
      .find((bouton) => bouton.getAttribute("aria-label")?.includes("Nov 2026"));
    expect(boutonNovembre).toBeTruthy();
    await act(async () => { boutonNovembre!.click(); });
    for (let i = 0; i < 10 && !statut().includes("Nov 2026"); i += 1) await tour();

    // Chargement du nouveau bucket toujours en vol : aucun événement de
    // l'ancien bucket (« all », 1 affiché) ne doit subsister.
    expect(statut()).toContain("Nov 2026");
    expect(statut()).toContain("showing 0");
    expect(statut()).not.toContain("showing 1");

    // L'échec du nouveau bucket laisse l'état vide, sans résurrection.
    await act(async () => { novembre.reject(new TypeError("réseau coupé")); });
    for (let i = 0; i < 10; i += 1) await tour();
    expect(statut()).toContain("showing 0");
  }, 15_000);
});
