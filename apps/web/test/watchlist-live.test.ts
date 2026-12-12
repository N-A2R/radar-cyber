// @vitest-environment node
/** Export CSV de la veille : injection de formule neutralisée par apostrophe. */
import { describe, expect, it } from "vitest";
import { toWatchlistCsv, type WatchlistAlertRow } from "../src/components/watchlist-live";

function row(title: string): WatchlistAlertRow {
  return {
    id: 1,
    createdAt: "2026-12-12T00:00:00Z",
    severity: 1,
    status: "open",
    ruleId: "rule-x",
    orgId: null,
    orgRef: null,
    title,
    scope: null,
  };
}

function titleCell(title: string): string {
  return toWatchlistCsv([row(title)]).trimEnd().split("\r\n")[1].split(",").at(-1) ?? "";
}

describe("toWatchlistCsv — injection de formule", () => {
  it.each([
    ["=2+2", "'=2+2"],
    ["+2+2", "'+2+2"],
    ["-2+2", "'-2+2"],
    ["@2+2", "'@2+2"],
  ])("préfixe %j par une apostrophe", (title, attendu) => {
    expect(titleCell(title)).toBe(attendu);
  });

  it("neutralise aussi après des blancs de tête", () => {
    expect(titleCell("  =2+2")).toBe("'  =2+2");
  });

  it("laisse inchangées les cellules sûres, vides et déjà apostrophées", () => {
    expect(titleCell("Alerte normale")).toBe("Alerte normale");
    expect(titleCell("")).toBe("");
    expect(titleCell("'=2+2")).toBe("'=2+2");
  });

  it("garde l'échappement des guillemets sur une cellule neutralisée", () => {
    expect(titleCell('=a"b')).toBe(`"'=a""b"`);
  });
});
