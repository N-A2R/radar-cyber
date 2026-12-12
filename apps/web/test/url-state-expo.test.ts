/**
 * URL partageable du filtre d'effectif et du tri par exposition.
 * Fonctions pures : aucun DOM, aucune API.
 */
import { describe, expect, it } from "vitest";
import { DEFAULT_STATE, parseHash, toHash } from "../src/url-state";

describe("url-state — effectif minimal et exposition", () => {
  it("relit `min` comme seuil d'effectif, et neutralise les valeurs invalides", () => {
    expect(parseHash("#/map?panel=directory&min=50").directory.effectifMin).toBe(50);
    expect(parseHash("#/map?panel=directory").directory.effectifMin).toBeNull();
    expect(parseHash("#/map?panel=directory&min=abc").directory.effectifMin).toBeNull();
    expect(parseHash("#/map?panel=directory&min=0").directory.effectifMin).toBeNull();
  });

  it("sérialise `min` seulement quand le seuil est actif", () => {
    const state = {
      ...DEFAULT_STATE,
      view: "map" as const,
      mapPanel: "directory" as const,
      directory: { ...DEFAULT_STATE.directory, effectifMin: 50 },
    };
    expect(toHash(state)).toContain("min=50");
    expect(toHash({
      ...state,
      directory: { ...state.directory, effectifMin: null },
    })).not.toContain("min=");
  });

  it("relit `dmin` quand l'annuaire est une slice inactive", () => {
    expect(parseHash("#/sources?tab=corpus&dmin=50").directory.effectifMin).toBe(50);
  });

  it("conserve le tri exposureScore et retombe sur le tri par défaut sinon", () => {
    expect(parseHash("#/map?panel=directory&sort=exposureScore").directory.sort)
      .toBe("exposureScore");
    expect(parseHash("#/map?panel=directory&sort=nimportequoi").directory.sort)
      .toBe(DEFAULT_STATE.directory.sort);
  });
});
