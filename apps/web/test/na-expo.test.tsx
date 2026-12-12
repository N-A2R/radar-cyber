// @vitest-environment jsdom
/**
 * Vue Nouvelle-Aquitaine — exposition mesurée, sans score inventé.
 * Le département est sélectionné, les organisations sont chargées localement :
 * aucun appel réseau, aucun score ReCyF mélangé au score CTEM.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import NaView from "../src/components/NaView";
import type { NaViewProps } from "../src/contracts";
import type { Org } from "../src/api";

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

const testGlobals = globalThis as unknown as Record<string, unknown>;
testGlobals.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

function mount(overrides: Partial<NaViewProps> = {}) {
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
  return props;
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

afterEach(() => {
  act(() => { root.unmount(); });
  container.remove();
});

describe("NaView — exposition mesurée", () => {
  it("filtre les organisations du département avec NA 50+", () => {
    mount();
    expect(new Set(noms())).toEqual(new Set([
      "Hôpital Aiglon", "Mairie Riveraine", "Atelier Modeste", "Association Non Scorée",
    ]));

    clic(bouton("NA 50+"));
    expect(new Set(noms())).toEqual(new Set([
      "Hôpital Aiglon", "Mairie Riveraine", "Association Non Scorée",
    ]));
  });

  it("classe par Risque par défaut et n'affiche pas de score numérique pour une org non scorée", () => {
    mount();
    const tri = container.querySelector<HTMLSelectElement>(".na-org-tri");
    expect(tri?.value).toBe("risque");

    // L'ordre suit l'exposition mesurée, pas le volume d'événements.
    expect(noms()).toEqual([
      "Hôpital Aiglon", "Mairie Riveraine", "Atelier Modeste", "Association Non Scorée",
    ]);

    const scoreMesure = ligne("Hôpital Aiglon").querySelector(".na-org-score")?.textContent ?? "";
    expect(scoreMesure).toContain("Exposition 91/100");

    const scoreAbsent = ligne("Association Non Scorée").querySelector(".na-org-score")?.textContent ?? "";
    expect(scoreAbsent).toMatch(/non scorée/i);
    expect(scoreAbsent).not.toMatch(/\d+\s*\/\s*100/);
    expect(scoreAbsent).not.toMatch(/\b(91|64|23)\b/);
  });
});
