// @vitest-environment jsdom
/**
 * Annuaire en mode serveur : les filtres d'effectif et de tri doivent partir
 * dans la requête API, pas seulement changer l'affichage local.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import DirectoryView from "../src/components/DirectoryView";
import type { DirectoryResponse } from "../src/api";
import { DEFAULT_DIRECTORY } from "../src/url-state";

const { directory } = vi.hoisted(() => ({ directory: vi.fn() }));
vi.mock("../src/api", () => ({ api: { directory } }));

const testGlobals = globalThis as unknown as Record<string, unknown>;
testGlobals.IS_REACT_ACT_ENVIRONMENT = true;

const REPONSE: DirectoryResponse = {
  rows: [{
    id: 1,
    name: "Hôpital Aiglon",
    slug: "hopital-aiglon",
    kind: "entreprise",
    sector: null,
    city: "Bordeaux",
    dept: "33",
    lat: null,
    lon: null,
    eventCount: 0,
    effectifMin: 120,
    exposureScore: 0.82,
  }],
  total: 1,
  page: 0,
  limit: DEFAULT_DIRECTORY.size,
  facets: { kind: [], sector: [], dept: [] },
  truncated: false,
  tookMs: 0,
};

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  directory.mockReset();
  directory.mockResolvedValue(REPONSE);
});

afterEach(() => {
  act(() => { root.unmount(); });
  host.remove();
});

async function mount(): Promise<void> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root.render(
      <DirectoryView
        orgs={[]}
        loading={false}
        error={null}
        onOpenOrg={() => {}}
        server
        urlState={DEFAULT_DIRECTORY}
      />,
    );
  });
}

async function attendre(check: () => void): Promise<void> {
  const limite = Date.now() + 2_000;
  for (;;) {
    try {
      check();
      return;
    } catch (erreur) {
      if (Date.now() > limite) throw erreur;
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, 10);
      await act(async () => { await promise; });
    }
  }
}

function dernierAppel(): Record<string, unknown> {
  return (directory.mock.calls.at(-1)?.[0] ?? {}) as Record<string, unknown>;
}

function bouton(label: string): HTMLButtonElement {
  const found = [...host.querySelectorAll("button")]
    .find((element) => element.textContent?.replace(/\s+/g, " ").trim() === label);
  if (!found) throw new Error(`Bouton introuvable : ${label}`);
  return found as HTMLButtonElement;
}

function boutonExposition(): HTMLButtonElement {
  const entete = [...host.querySelectorAll("th")]
    .find((th) => th.textContent?.includes("Exposition"));
  const found = entete?.querySelector("button");
  if (!found) throw new Error("Colonne Exposition introuvable");
  return found;
}

describe("DirectoryView serveur — exposition et effectif", () => {
  it("envoie les valeurs par défaut au montage", async () => {
    await mount();
    await attendre(() => {
      expect(directory).toHaveBeenCalled();
      expect(dernierAppel()).toMatchObject({
        effectifMin: null,
        page: DEFAULT_DIRECTORY.page,
        limit: DEFAULT_DIRECTORY.size,
      });
    });
  });

  it("envoie effectifMin 50 puis revient à null au re-clic", async () => {
    await mount();

    act(() => { bouton("NA 50+").click(); });
    await attendre(() => {
      expect(dernierAppel()).toMatchObject({ effectifMin: 50, page: 0 });
    });

    act(() => { bouton("NA 50+").click(); });
    await attendre(() => {
      expect(dernierAppel()).toMatchObject({ effectifMin: null, page: 0 });
    });
  });

  it("envoie le tri Exposition décroissant", async () => {
    await mount();
    await attendre(() => { expect(boutonExposition()).toBeTruthy(); });

    act(() => { boutonExposition().click(); });
    await attendre(() => {
      expect(dernierAppel()).toMatchObject({ sort: "exposureScore", dir: "desc" });
    });
  });
});
