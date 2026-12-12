// @vitest-environment jsdom
/**
 * Coût du rendu live : compteurs d'appels (spies), pas de timing.
 * Signature de pack, cache de pack, décision de frame, temps shader,
 * dédoublonnage du téléversement GPU et mémoïsation des features.
 */
import { describe, expect, it, vi } from "vitest";
import {
  attackSignature,
  createAttackPackCache,
  LiveAttackRenderer,
  liveFrameTimeMs,
  packAttacks,
  packAttacksInto,
  shouldDrawLiveFrame,
  type LiveAttack,
} from "../src/map/live3d";
import { buildEventFeatures, orgCollection } from "../src/map/features";
import type { MapEvent, MapOrg } from "../src/map/Map3D";

function attack(id: string, patch: Partial<LiveAttack> = {}): LiveAttack {
  return {
    id,
    family: "phishing",
    assertionType: "observed",
    severity: 3,
    observedAt: "2026-11-22T10:00:00Z",
    lat: 44.8,
    lon: -0.6,
    orgId: null,
    sourceId: "s1",
    dept: "33",
    ...patch,
  };
}

describe("signature de pack", () => {
  it("est stable pour un contenu identique", () => {
    expect(attackSignature([attack("a"), attack("b")])).toBe(attackSignature([attack("a"), attack("b")]));
  });

  it("change dès qu'un champ packé change, y compris en mutation en place", () => {
    const base = attackSignature([attack("a")]);
    expect(attackSignature([attack("a", { severity: 5 })])).not.toBe(base);
    expect(attackSignature([attack("a", { lon: -0.5 })])).not.toBe(base);
    expect(attackSignature([attack("a", { family: "malware" })])).not.toBe(base);
    expect(attackSignature([attack("a"), attack("b")])).not.toBe(base);
    const list = [attack("a")];
    const before = attackSignature(list);
    list[0]!.lat = 45.1;
    expect(attackSignature(list)).not.toBe(before);
  });
});

describe("cache de pack", () => {
  it("ne re-packe pas quand les attaques n'ont pas changé", () => {
    const pack = vi.fn(packAttacksInto);
    const cache = createAttackPackCache(pack);
    const list = [attack("a"), attack("b")];

    const first = cache.update(list);
    expect(first.changed).toBe(true);
    expect(pack).toHaveBeenCalledTimes(1);
    const buffer = first.data.buffer;

    const second = cache.update([...list]);
    expect(second.changed).toBe(false);
    expect(second.data).toBe(first.data);
    expect(pack).toHaveBeenCalledTimes(1);

    list.pop();
    const third = cache.update(list);
    expect(third.changed).toBe(true);
    expect(pack).toHaveBeenCalledTimes(2);
    // Le tampon sous-jacent est réutilisé tant que la capacité suffit.
    expect(third.data.buffer).toBe(buffer);
    expect(third.data.length).toBe(8);

    list.push(attack("c"), attack("d"), attack("e"));
    const fourth = cache.update(list);
    expect(fourth.changed).toBe(true);
    expect(fourth.data.length).toBe(4 * 8);
  });

  it("re-packe après une mutation en place d'une attaque", () => {
    const pack = vi.fn(packAttacksInto);
    const cache = createAttackPackCache(pack);
    const list = [attack("a")];
    cache.update(list);
    list[0]!.severity = 5;
    expect(cache.update(list).changed).toBe(true);
    expect(pack).toHaveBeenCalledTimes(2);
  });
});

describe("pack réutilisé", () => {
  it("écrit dans le tampon fourni et renvoie une vue exacte", () => {
    const target = new Float32Array(32);
    const out = packAttacksInto([attack("a")], target);
    expect(out.buffer).toBe(target.buffer);
    expect(out.length).toBe(8);
    expect(Array.from(out)).toEqual(Array.from(packAttacks([attack("a")])));
  });

  it("alloue seulement si la cible est trop petite", () => {
    const out = packAttacksInto([attack("a"), attack("b")], new Float32Array(8));
    expect(out.length).toBe(16);
  });
});

describe("décision de frame", () => {
  it("ne dessine rien quand l'onglet est caché ou sans attaque", () => {
    expect(shouldDrawLiveFrame(true, 10)).toBe(false);
    expect(shouldDrawLiveFrame(false, 0)).toBe(false);
    expect(shouldDrawLiveFrame(true, 0)).toBe(false);
    expect(shouldDrawLiveFrame(false, 1)).toBe(true);
  });

  it("fige le temps du shader en reduced-motion", () => {
    expect(liveFrameTimeMs(1234, true)).toBe(0);
    expect(liveFrameTimeMs(1234, false)).toBe(1234);
  });
});

describe("téléversement GPU", () => {
  it("ne re-téléverse pas des attaques identiques", () => {
    const gl = {
      VERTEX_SHADER: 1, FRAGMENT_SHADER: 2, COMPILE_STATUS: 3, LINK_STATUS: 4,
      ARRAY_BUFFER: 5, FLOAT: 6, POINTS: 7, SRC_ALPHA: 8, ONE_MINUS_SRC_ALPHA: 9, ONE: 10,
      uploads: 0,
      createShader: () => ({}), shaderSource: () => {}, compileShader: () => {},
      getShaderParameter: () => true, getShaderInfoLog: () => "", deleteShader: () => {},
      createProgram: () => ({}), attachShader: () => {}, linkProgram: () => {},
      getProgramParameter: () => true, getProgramInfoLog: () => "", deleteProgram: () => {},
      useProgram: () => {},
      createBuffer: () => ({}), bindBuffer: () => {}, bufferData: () => { gl.uploads++; },
      getUniformLocation: () => ({}), getAttribLocation: () => 0, enableVertexAttribArray: () => {},
      vertexAttribPointer: () => {}, uniformMatrix4fv: () => {}, uniform1f: () => {},
      blendFuncSeparate: () => {}, drawArrays: () => {},
      isContextLost: () => false, deleteBuffer: () => {},
    };
    const renderer = new LiveAttackRenderer(gl as unknown as WebGL2RenderingContext);
    renderer.setAttacks([attack("a"), attack("b")]);
    renderer.setAttacks([attack("a"), attack("b")]);
    expect(gl.uploads).toBe(1);
    renderer.setAttacks([attack("a"), attack("b"), attack("c")]);
    expect(gl.uploads).toBe(2);
  });
});

describe("features mémoïsées", () => {
  const event: MapEvent = { id: "e1", title: "t", family: "phishing", assertionType: "observed", lat: 44.8, lon: -0.6 };
  const org: MapOrg = { id: 1, name: "Org", slug: "org", kind: "company", city: "Bordeaux", lat: 44.8, lon: -0.6 };
  const events = [event];
  const orgs = [org];

  it("renvoie la même référence pour des entrées identiques", () => {
    expect(buildEventFeatures(events, 0.01, false, "stroke")).toBe(buildEventFeatures(events, 0.01, false, "stroke"));
    expect(orgCollection(orgs)).toBe(orgCollection(orgs));
  });

  it("recalcule quand un paramètre change", () => {
    expect(buildEventFeatures(events, 0.01, false, "stroke")).not.toBe(buildEventFeatures(events, 0.02, false, "stroke"));
    expect(buildEventFeatures(events, 0.01, false, "stroke")).not.toBe(buildEventFeatures(events, 0.01, false, "autre"));
    expect(orgCollection(orgs)).not.toBe(orgCollection([org]));
  });
});
