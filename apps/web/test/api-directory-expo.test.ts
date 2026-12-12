/**
 * Sérialisation de la requête annuaire côté client.
 * `fetch` est remplacé : on inspecte l'URL réellement demandée, sans réseau.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../src/api";

let urls: string[] = [];

beforeEach(() => {
  urls = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    urls.push(String(input));
    return {
      ok: true,
      status: 200,
      json: async () => ({
        rows: [],
        total: 0,
        page: 0,
        limit: 50,
        facets: { kind: [], sector: [], dept: [] },
        truncated: false,
        tookMs: 0,
      }),
    } as Response;
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Le client préfixe BASE (`/api`) : on teste le chemin relatif utile. */
function parametres(url: string): URLSearchParams {
  return new URL(url, "http://local").searchParams;
}

describe("api.directory — exposition et effectif", () => {
  it("sérialise effectifMin, sort, dir et limit", async () => {
    await api.directory({ effectifMin: 50, sort: "exposureScore", dir: "desc", limit: 25 });

    expect(urls[0].replace(/^\/api/, "")).toMatch(/^\/directory\?/);
    const params = parametres(urls[0]);
    expect(params.get("effectifMin")).toBe("50");
    expect(params.get("sort")).toBe("exposureScore");
    expect(params.get("dir")).toBe("desc");
    expect(params.get("limit")).toBe("25");
  });

  it("n'ajoute aucune query sans filtre", async () => {
    await api.directory({});
    expect(urls[0]).toBe("/api/directory");
  });

  it("omet effectifMin quand il est null ou 0", async () => {
    // Comportement actuel : `if (params.effectifMin)` traite 0 comme absent.
    // Un seuil nul ne filtre rien ; seule une valeur positive est envoyée.
    await api.directory({ effectifMin: null });
    await api.directory({ effectifMin: 0 });

    expect(parametres(urls[0]).has("effectifMin")).toBe(false);
    expect(parametres(urls[1]).has("effectifMin")).toBe(false);
  });
});
