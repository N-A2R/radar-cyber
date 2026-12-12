// @vitest-environment jsdom
/**
 * Annuaire local — effectif minimal et exposition mesurée.
 * Aucune API : les organisations sont filtrées et triées en mémoire, comme
 * dans la démonstration hors ligne. Le score affiché vient de `exposureScore`.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import DirectoryView from "../src/components/DirectoryView";
import type { Org } from "../src/api";
import { DEFAULT_DIRECTORY } from "../src/url-state";

type OrgExpo = Org & { effectifMin: number | null; exposureScore: number | null };

function org(
  id: number,
  name: string,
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
    dept: "33",
    lat: null,
    lon: null,
    eventCount,
    effectifMin,
    exposureScore,
  };
}

/** Effectifs et scores variés : un NULL, un sous le seuil, un pile à 50. */
const ORGS: OrgExpo[] = [
  org(1, "Hôpital Aiglon", 1, 120, 0.82),
  org(2, "Mairie Riveraine", 2, 50, 0.37),
  org(3, "Atelier Modeste", 3, 12, 0.11),
  org(4, "Association Non Scorée", 0, 60, null),
];

const testGlobals = globalThis as unknown as Record<string, unknown>;
testGlobals.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

function mount() {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root.render(
      <DirectoryView
        orgs={ORGS}
        loading={false}
        error={null}
        onOpenOrg={vi.fn()}
        server={false}
        urlState={DEFAULT_DIRECTORY}
        onUrlStateChange={vi.fn()}
      />,
    );
  });
}

function clic(element: Element) {
  act(() => { (element as HTMLElement).click(); });
}

function bouton(label: string): HTMLButtonElement {
  const found = [...container.querySelectorAll("button")]
    .find((element) => element.textContent?.replace(/\s+/g, " ").trim() === label);
  if (!found) throw new Error(`Bouton introuvable : ${label}`);
  return found as HTMLButtonElement;
}

function lignes(): HTMLTableRowElement[] {
  return [...container.querySelectorAll<HTMLTableRowElement>("tbody tr")]
    .filter((row) => !row.hasAttribute("aria-hidden"));
}

function noms(): string[] {
  return lignes().map(
    (row) => row.querySelector(".directory__name")?.textContent?.trim() ?? "",
  );
}

function enteteExposition(): HTMLTableCellElement {
  const found = [...container.querySelectorAll<HTMLTableCellElement>("thead th")]
    .find((th) => th.textContent?.includes("Exposition"));
  if (!found) throw new Error("Colonne Exposition introuvable");
  return found;
}

function celluleExposition(row: HTMLTableRowElement): HTMLTableCellElement {
  const cell = row.cells[enteteExposition().cellIndex];
  if (!cell) throw new Error("Cellule Exposition introuvable");
  return cell;
}

function scoresAffiches(): number[] {
  return lignes().map((row) => {
    const texte = celluleExposition(row).textContent ?? "";
    const chiffre = texte.match(/\d+/);
    return chiffre ? Number(chiffre[0]) : -1;
  });
}

function estDecroissant(values: number[]): boolean {
  return values.every((value, index) => index === 0 || values[index - 1] >= value);
}

afterEach(() => {
  act(() => { root.unmount(); });
  container.remove();
});

describe("DirectoryView — exposition mesurée", () => {
  it("filtre les organisations avec NA 50+", () => {
    mount();
    expect(new Set(noms())).toEqual(new Set([
      "Hôpital Aiglon", "Mairie Riveraine", "Atelier Modeste", "Association Non Scorée",
    ]));

    clic(bouton("NA 50+"));
    expect(new Set(noms())).toEqual(new Set([
      "Hôpital Aiglon", "Mairie Riveraine", "Association Non Scorée",
    ]));
  });

  it("affiche le score sur 100 et marque une organisation non scorée", () => {
    mount();
    expect(enteteExposition().textContent).toContain("Exposition");

    const aiglon = lignes().find(
      (row) => row.querySelector(".directory__name")?.textContent?.trim() === "Hôpital Aiglon",
    );
    const nonScoree = lignes().find(
      (row) => row.querySelector(".directory__name")?.textContent?.trim() === "Association Non Scorée",
    );
    if (!aiglon || !nonScoree) throw new Error("Lignes attendues introuvables");

    const score = celluleExposition(aiglon).textContent ?? "";
    expect(score).toMatch(/\b82\b/);
    expect(score).not.toMatch(/0[.,]82/);

    const absent = celluleExposition(nonScoree).textContent ?? "";
    expect(absent).toMatch(/non scorée|—/);
  });

  it("trie par Exposition décroissante et place NULL en dernier", () => {
    mount();
    const entete = enteteExposition();
    const cible = entete.querySelector("button") ?? entete;

    if (!estDecroissant(scoresAffiches())) clic(cible);
    if (!estDecroissant(scoresAffiches())) clic(cible);

    expect(scoresAffiches()).toEqual([82, 37, 11, -1]);
    expect(noms()[noms().length - 1]).toBe("Association Non Scorée");
  });
});
