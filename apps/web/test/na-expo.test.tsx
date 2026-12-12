// @vitest-environment jsdom
/**
 * Vue Nouvelle-Aquitaine — exposition mesurée, sans score inventé.
 * Le département est sélectionné : la liste vient de l'annuaire serveur
 * (`api.directory`, mocké ici), jamais de l'échantillon global d'App.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import NaView from "../src/components/NaView";
import type { NaViewProps } from "../src/contracts";
import { api, type DirectoryQuery, type DirectoryResponse, type Org } from "../src/api";

type OrgExpo = Org & { effectifMin: number | null; exposureScore: number | null };

function org(
  id: number,
  name: string,
  dept: string,
  eventCount: number,
  effectifMin: number | null,
  exposureScore: number | null,
): OrgExpo {
  return {
    id,
    name,
    slug: `org-${id}`,
    kind: "entreprise",
    sector: null,
    city: "Bordeaux",
    dept,
    lat: null,
    lon: null,
    eventCount,
    effectifMin,
    exposureScore,
  };
}

/** Scores décroissants volontairement opposés au volume d'événements. */
const ORGS: OrgExpo[] = [
  org(1, "Hôpital Aiglon", "33", 1, 120, 0.91),
  org(2, "Mairie Riveraine", "33", 4, 50, 0.64),
  org(3, "Atelier Modeste", "33", 6, 12, 0.23),
  org(4, "Association Non Scorée", "33", 2, 60, null),
  org(5, "Observatoire Poitevin", "86", 9, 200, 0.99),
];

const directory = vi.spyOn(api, "directory");

/** Réplique minimale du contrat serveur : filtre, tri, pagination, total. */
function reponseDirectory(params: DirectoryQuery = {}): DirectoryResponse {
  let rows = ORGS.filter((o) => !params.dept || o.dept === params.dept);
  if (params.effectifMin != null) {
    rows = rows.filter((o) => (o.effectifMin ?? -1) >= (params.effectifMin as number));
  }
  const sort = params.sort ?? "relevance";
  const dir = params.dir ?? "asc";
  const signe = dir === "asc" ? 1 : -1;
  rows = [...rows].sort((a, b) => {
    if (sort === "name") return signe * a.name.localeCompare(b.name, "fr");
    if (sort === "eventCount") {
      return signe * (a.eventCount - b.eventCount || a.name.localeCompare(b.name, "fr"));
    }
    if (sort === "exposureScore") {
      const sa = a.exposureScore ?? -1;
      const sb = b.exposureScore ?? -1;
      return signe * (sa - sb || a.eventCount - b.eventCount || a.name.localeCompare(b.name, "fr"));
    }
    return 0;
  });
  const page = params.page ?? 0;
  const limit = params.limit ?? 200;
  return {
    rows: rows.slice(page * limit, page * limit + limit),
    total: rows.length,
    page,
    limit,
    facets: { kind: [], sector: [], dept: [] },
    truncated: false,
    tookMs: 1,
  };
}

const testGlobals = globalThis as unknown as Record<string, unknown>;
testGlobals.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

async function attendre() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function mount(overrides: Partial<NaViewProps> = {}) {
  const props: NaViewProps = {
    orgs: ORGS,
    overview: null,
    fil: null,
    loading: false,
    error: null,
    dept: "33",
    onSelectDept: vi.fn(),
    onOpenOrg: vi.fn(),
    ...overrides,
  };
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => { root.render(<NaView {...props} />); });
  await attendre();
  return props;
}

async function clic(element: Element) {
  act(() => { (element as HTMLElement).click(); });
  await attendre();
}

function bouton(label: string): HTMLButtonElement {
  const found = [...container.querySelectorAll("button")]
    .find((element) => element.textContent?.replace(/\s+/g, " ").trim() === label);
  if (!found) throw new Error(`Bouton introuvable : ${label}`);
  return found as HTMLButtonElement;
}

function organisations(): HTMLElement[] {
  return [...container.querySelectorAll<HTMLElement>("button.na-ligne-org[data-org]")];
}

function noms(): string[] {
  return organisations().map(
    (element) => element.querySelector(".na-ligne-nom")?.textContent?.trim() ?? "",
  );
}

function ligne(name: string): HTMLElement {
  const found = organisations().find(
    (element) => element.querySelector(".na-ligne-nom")?.textContent?.trim() === name,
  );
  if (!found) throw new Error(`Organisation introuvable : ${name}`);
  return found;
}

async function choisirTri(valeur: string) {
  const select = container.querySelector<HTMLSelectElement>(".na-org-tri");
  if (!select) throw new Error("Select de tri introuvable");
  act(() => {
    select.value = valeur;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await attendre();
}

beforeEach(() => {
  directory.mockReset();
  directory.mockImplementation(async (params) => reponseDirectory(params ?? {}));
});

afterEach(() => {
  act(() => { root.unmount(); });
  container.remove();
});

describe("NaView — exposition mesurée", () => {
  it("charge la liste du département via l'annuaire puis filtre NA 50+", async () => {
    await mount();
    expect([...noms()].sort()).toEqual([
      "Association Non Scorée", "Atelier Modeste", "Hôpital Aiglon", "Mairie Riveraine",
    ].sort());
    expect(directory.mock.calls[0][0]).toMatchObject({
      dept: "33", effectifMin: null, sort: "exposureScore", dir: "desc", limit: 200, page: 0,
    });

    await clic(bouton("NA 50+"));
    expect([...noms()].sort()).toEqual([
      "Association Non Scorée", "Hôpital Aiglon", "Mairie Riveraine",
    ].sort());
    expect(directory.mock.calls.at(-1)?.[0]).toMatchObject({
      dept: "33", effectifMin: 50,
    });
  });

  it("classe par Risque par défaut, suit le tri serveur et n'invente pas de score", async () => {
    await mount();
    const tri = container.querySelector<HTMLSelectElement>(".na-org-tri");
    expect(tri?.value).toBe("risque");

    // L'ordre suit l'exposition mesurée renvoyée par le serveur, pas le volume.
    expect(noms()).toEqual([
      "Hôpital Aiglon", "Mairie Riveraine", "Atelier Modeste", "Association Non Scorée",
    ]);

    const scoreMesure = ligne("Hôpital Aiglon").querySelector(".na-org-score")?.textContent ?? "";
    expect(scoreMesure).toContain("Exposition 91/100");

    const scoreAbsent = ligne("Association Non Scorée").querySelector(".na-org-score")?.textContent ?? "";
    expect(scoreAbsent).toMatch(/non scorée/i);
    expect(scoreAbsent).not.toMatch(/\d+\s*\/\s*100/);
    expect(scoreAbsent).not.toMatch(/\b(91|64|23)\b/);

    await choisirTri("evenements");
    expect(directory.mock.calls.at(-1)?.[0]).toMatchObject({ sort: "eventCount", dir: "desc" });
    expect(noms()).toEqual([
      "Atelier Modeste", "Mairie Riveraine", "Association Non Scorée", "Hôpital Aiglon",
    ]);

    await choisirTri("nom");
    expect(directory.mock.calls.at(-1)?.[0]).toMatchObject({ sort: "name", dir: "asc" });
    expect(noms()).toEqual([
      "Association Non Scorée", "Atelier Modeste", "Hôpital Aiglon", "Mairie Riveraine",
    ]);
  });

  it("affiche la synthèse et le total depuis la réponse serveur", async () => {
    await mount();
    const synthese = container.querySelector(".na-synthese")?.textContent ?? "";
    expect(synthese).toMatch(/3 scorées · moyenne 59\/100 sur les 4 affichées/);
    expect(synthese).toContain("source : annuaire serveur");

    const total = container.querySelector('[data-testid="na-liste-total"]')?.textContent ?? "";
    expect(total).toContain("4 organisations au total");
    expect(total).toContain("200 par page");
    expect(container.textContent).not.toContain("échantillon");
  });

  it("montre l'erreur de l'annuaire et permet de relancer", async () => {
    directory.mockRejectedValueOnce(new Error("annuaire indisponible"));
    await mount();

    const alerte = container.querySelector('[role="alert"]');
    expect(alerte?.textContent).toContain("annuaire indisponible");
    expect(noms()).toEqual([]);

    await clic(bouton("Relancer le chargement de la liste"));
    expect(directory).toHaveBeenCalledTimes(2);
    expect(noms().length).toBe(4);
  });

  it("annule la requête précédente au changement de département", async () => {
    const props = await mount();
    const premierSignal = directory.mock.calls[0][1] as AbortSignal;
    expect(premierSignal.aborted).toBe(false);

    act(() => { root.render(<NaView {...props} dept="86" />); });
    await attendre();

    expect(premierSignal.aborted).toBe(true);
    expect(directory.mock.calls.at(-1)?.[0]).toMatchObject({ dept: "86" });
    expect(noms()).toEqual(["Observatoire Poitevin"]);
  });
});
