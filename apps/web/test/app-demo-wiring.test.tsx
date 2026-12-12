// @vitest-environment jsdom
/**
 * Câblage App → SourcesWorkspace : la prop `demo` doit refléter MOCK_MODE
 * (VITE_DATA_MODE === "mock"), jamais une valeur codée en dur. SourcesWorkspace
 * est moqué (même patron que shell-navigation) et la prop reçue est exposée
 * dans le DOM pour l'assertion. MOCK_MODE est lu à l'import du module App :
 * chaque cas réimporte App après vi.resetModules() avec l'env forcé.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/components/SourcesWorkspace", async () => {
  const React = await import("react");
  return {
    default: ({ demo }: { demo?: boolean }) =>
      React.createElement("div", {
        "data-testid": "sources-workspace",
        "data-demo": String(demo),
      }),
  };
});

const testGlobals = globalThis as unknown as Record<string, unknown>;
testGlobals.IS_REACT_ACT_ENVIRONMENT = true;

class FakeEventSource {
  addEventListener() {}
  close() {}
}

let host: HTMLDivElement;
let root: Root | undefined;

async function settle(): Promise<void> {
  for (let i = 0; i < 30; i++) {
    await act(async () => {
      await Promise.resolve();
    });
    if (host.querySelector("[data-testid='sources-workspace']")) return;
    const delai = Promise.withResolvers<void>();
    setTimeout(delai.resolve, 10);
    await delai.promise;
    await act(async () => {});
  }
}

async function mountSources(mode: "mock" | "live"): Promise<string | undefined> {
  vi.stubEnv("VITE_DATA_MODE", mode === "mock" ? "mock" : "live");
  vi.resetModules();
  // Import dynamique intentionnel : MOCK_MODE est figé à l'import de App,
  // un import statique ne pourrait pas relire VITE_DATA_MODE entre les cas.
  const { default: App } = await import("../src/App");
  window.location.hash = "#/sources";
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(createElement(App));
  });
  await settle();
  return host.querySelector<HTMLElement>("[data-testid='sources-workspace']")?.dataset.demo;
}

beforeEach(() => {
  localStorage.setItem("radar_token", "jeton-de-test");
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 503, json: async () => ({}) } as Response)));
  vi.stubGlobal("EventSource", FakeEventSource);
});

afterEach(async () => {
  if (root) {
    await act(async () => {
      root!.unmount();
    });
  }
  root = undefined;
  host?.remove();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("App → SourcesWorkspace : prop demo", () => {
  it("reçoit demo=true en mode mock (VITE_DATA_MODE=mock)", async () => {
    expect(await mountSources("mock")).toBe("true");
  });

  it("reçoit demo=false hors mode mock", async () => {
    expect(await mountSources("live")).toBe("false");
  });
});
