// @vitest-environment jsdom
/** Lisibilité des attaques live : helpers purs, sans GPU ni timing réel. */
import { describe, expect, it, vi } from "vitest";
import {
  attackObservedSeconds,
  createAttackPackCache,
  LIVE_FADE_FLOOR,
  LIVE_FADE_WINDOW_SEC,
  liveAttackColor,
  liveAttackFade,
  liveAttackSeverity,
  liveAttackVisual,
  liveClockSeconds,
  liveFrameTimeMs,
  packAttacks,
  packAttacksInto,
  type LiveAttack,
} from "../src/map/live3d";

const OBSERVED = "2026-01-02T03:04:05.600Z";

function attack(patch: Partial<LiveAttack> = {}): LiveAttack {
  return {
    id: "a",
    family: "ransomware",
    assertionType: "observed",
    severity: 3,
    observedAt: OBSERVED,
    lat: 44.8,
    lon: -0.6,
    orgId: null,
    sourceId: "s1",
    dept: "33",
    ...patch,
  };
}

describe("attributs visuels par attaque", () => {
  it("fait croître taille et intensité avec la sévérité, dans des bornes fixes", () => {
    const low = liveAttackSeverity(1);
    const mid = liveAttackSeverity(3);
    const high = liveAttackSeverity(5);
    expect(low.size).toBeLessThan(mid.size);
    expect(mid.size).toBeLessThan(high.size);
    expect(low.intensity).toBeLessThan(mid.intensity);
    expect(mid.intensity).toBeLessThan(high.intensity);
    expect(liveAttackSeverity(99)).toEqual(high);
    expect(liveAttackSeverity(Number.NaN)).toEqual(low);
  });

  it("reflète les jetons de famille et garde un repli neutre", () => {
    const ransomware = liveAttackColor("ransomware");
    expect(ransomware[0]).toBeCloseTo(234 / 255, 3);
    expect(ransomware[1]).toBeCloseTo(85 / 255, 3);
    expect(ransomware[2]).toBeCloseTo(72 / 255, 3);
    expect(ransomware).not.toEqual(liveAttackColor("phishing"));
    const repli = liveAttackColor("famille-inconnue");
    expect(repli[0]).toBeCloseTo(128 / 255, 3);
    expect(repli[1]).toBeCloseTo(136 / 255, 3);
    expect(repli[2]).toBeCloseTo(150 / 255, 3);
  });

  it("exporte couleur, taille, intensité et seconde UTC pour le pack", () => {
    const visual = liveAttackVisual(attack({ severity: 5, family: "phishing" }));
    expect(visual.color).toEqual(liveAttackColor("phishing"));
    expect(visual.size).toBe(liveAttackSeverity(5).size);
    expect(visual.intensity).toBe(liveAttackSeverity(5).intensity);
    expect(visual.observedSeconds).toBeCloseTo(3 * 3600 + 4 * 60 + 5.6, 3);
    expect(attackObservedSeconds("date invalide")).toBe(-1);
    expect(liveClockSeconds(Number.NaN)).toBe(-1);
  });

  it("écrit ces attributs dans le pack sans changer le stride de huit floats", () => {
    const low = attack({ id: "low", severity: 1 });
    const high = attack({ id: "high", severity: 5 });
    const data = packAttacks([low, high]);
    expect(data).toHaveLength(16);
    expect(data[6]).toBeCloseTo(liveAttackSeverity(1).size, 4);
    expect(data[14]).toBeCloseTo(liveAttackSeverity(5).size, 4);
    expect(data[7]).toBeCloseTo(attackObservedSeconds(OBSERVED), 3);
    const lowColor = data.slice(3, 6).reduce((a, b) => a + b, 0);
    const highColor = data.slice(11, 14).reduce((a, b) => a + b, 0);
    expect(highColor).toBeGreaterThan(lowColor);
  });
});

describe("fondu temporel borné", () => {
  it("reste entre le plancher et 1 pour tout âge", () => {
    expect(liveAttackFade(-10)).toBe(1);
    expect(liveAttackFade(0)).toBe(1);
    expect(liveAttackFade(LIVE_FADE_WINDOW_SEC / 2)).toBeCloseTo(0.625, 5);
    expect(liveAttackFade(LIVE_FADE_WINDOW_SEC)).toBe(LIVE_FADE_FLOOR);
    expect(liveAttackFade(10 * LIVE_FADE_WINDOW_SEC)).toBe(LIVE_FADE_FLOOR);
    expect(liveAttackFade(Number.NaN)).toBe(LIVE_FADE_FLOOR);
  });

  it("fige l'horloge du shader en reduced-motion", () => {
    expect(liveFrameTimeMs(4321, true)).toBe(0);
    expect(liveFrameTimeMs(4321, false)).toBe(4321);
  });
});

describe("cache de pack sans allocation", () => {
  it("ne repacke ni ne réalloue quand la signature est inchangée", () => {
    const pack = vi.fn(packAttacksInto);
    const cache = createAttackPackCache(pack);
    const list = [attack()];

    const first = cache.update(list);
    const buffer = first.data.buffer;
    const second = cache.update([...list]);

    expect(second.changed).toBe(false);
    expect(second.data).toBe(first.data);
    expect(second.data.buffer).toBe(buffer);
    expect(pack).toHaveBeenCalledTimes(1);

    list[0]!.observedAt = "2026-01-02T04:00:00.000Z";
    expect(cache.update(list).changed).toBe(true);
    expect(pack).toHaveBeenCalledTimes(2);
  });
});
