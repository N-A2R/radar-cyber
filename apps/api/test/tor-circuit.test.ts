// Rotation de circuit Tor et backoff par cause : tests unitaires, hors réseau.

import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  TOR_BACKOFF_DELAYS,
  classifyTorCause,
  noteTorFailure,
  resetTorBackoff,
  resetTorState,
  rotatedTorSocks,
  torBackoffRemainingMs,
  torCircuitStats,
  torFailureCount,
} from "../src/collectors/tor/tor-circuit.js";

const ENV = { RADAR_TOR_SOCKS: "socks5h://127.0.0.1:9050" };

beforeEach(() => resetTorState());

test("rotatedTorSocks garde le point de sortie et ajoute une isolation par source", () => {
  const a = rotatedTorSocks("onion:ccw:alpha", ENV)!;
  const b = rotatedTorSocks("onion:ccw:beta", ENV)!;
  const ua = new URL(a);
  const ub = new URL(b);
  assert.equal(ua.hostname, "127.0.0.1");
  assert.equal(ua.port, "9050");
  assert.ok(ua.username.startsWith("r"));
  assert.equal(ua.password.length, 20);
  assert.notEqual(ua.username, ub.username);
});

test("un échec circuit change le circuit de la source et applique un court backoff", () => {
  const before = rotatedTorSocks("onion:ccw:alpha", ENV)!;
  const delay = noteTorFailure(
    "onion:ccw:alpha",
    new Error("Socks5 proxy rejected connection - HostUnreachable"),
  );
  assert.equal(delay, TOR_BACKOFF_DELAYS.circuit[0]);
  assert.equal(torFailureCount("onion:ccw:alpha"), 1);
  assert.notEqual(rotatedTorSocks("onion:ccw:alpha", ENV), before);
  assert.ok(torBackoffRemainingMs("onion:ccw:alpha") > 0);
});

test("un échec change réellement de point de sortie : 2 puis 4 endpoints", () => {
  const deux = { RADAR_TOR_SOCKS_LIST: "socks5h://127.0.0.1:9050,socks5h://127.0.0.1:9051" };
  const source = "onion:rotation:deux";
  assert.equal(new URL(rotatedTorSocks(source, deux)!).port, "9050");
  noteTorFailure(source, new Error("circuit"));
  assert.equal(new URL(rotatedTorSocks(source, deux)!).port, "9051", "un échec doit quitter le proxy mort");
  noteTorFailure(source, new Error("circuit"));
  assert.equal(new URL(rotatedTorSocks(source, deux)!).port, "9050");

  const quatre = {
    RADAR_TOR_SOCKS_LIST: "socks5h://127.0.0.1:9050,socks5h://127.0.0.1:9051,socks5h://127.0.0.1:9052,socks5h://127.0.0.1:9053",
  };
  const sourceQuatre = "onion:rotation:quatre";
  const ports: string[] = [];
  for (let i = 0; i < 5; i++) {
    ports.push(new URL(rotatedTorSocks(sourceQuatre, quatre)!).port);
    noteTorFailure(sourceQuatre, new Error("circuit"));
  }
  assert.deepEqual(ports, ["9050", "9051", "9052", "9053", "9050"], "tous les points de sortie sont atteints");
});

test("la rotation dépend de la source, pas d'un curseur global", () => {
  const env = { RADAR_TOR_SOCKS_LIST: "socks5h://127.0.0.1:9050,socks5h://127.0.0.1:9051" };
  noteTorFailure("onion:rotation:alpha", new Error("circuit"));
  assert.equal(new URL(rotatedTorSocks("onion:rotation:alpha", env)!).port, "9051");
  assert.equal(new URL(rotatedTorSocks("onion:rotation:beta", env)!).port, "9050", "une autre source démarre au premier proxy");
});

test("les causes bloquée et contenu invalide ont des paliers distincts", () => {
  assert.equal(classifyTorCause({ permanent: true, message: "403" }), "blocked");
  assert.equal(classifyTorCause(new Error("délai dépassé via Tor")), "timeout");
  assert.equal(classifyTorCause(new Error("contenu invalide")), "invalid_content");
  assert.ok(TOR_BACKOFF_DELAYS.blocked[0]! > TOR_BACKOFF_DELAYS.timeout[0]!);
  assert.ok(TOR_BACKOFF_DELAYS.circuit[0]! < TOR_BACKOFF_DELAYS.invalid_content[0]!);
  const blocked = noteTorFailure("onion:ccw:blocked", { permanent: true, message: "403" });
  assert.equal(blocked, TOR_BACKOFF_DELAYS.blocked[0]);
});

test("un succès remet le circuit et le backoff à zéro", () => {
  noteTorFailure("onion:ccw:alpha", new Error("timeout"));
  assert.ok(torBackoffRemainingMs("onion:ccw:alpha") > 0);
  resetTorBackoff("onion:ccw:alpha");
  assert.equal(torBackoffRemainingMs("onion:ccw:alpha"), 0);
  assert.equal(torFailureCount("onion:ccw:alpha"), 0);
});

test("l'expiration du backoff ne remet pas les échecs à zéro : le 2e échec escalade", () => {
  const env = { RADAR_TOR_SOCKS_LIST: "socks5h://127.0.0.1:9050,socks5h://127.0.0.1:9051" };
  const source = "onion:ccw:expire";
  const t0 = 1_000_000;
  const d1 = noteTorFailure(source, new Error("circuit"), t0);
  assert.equal(d1, TOR_BACKOFF_DELAYS.circuit[0]);
  assert.equal(new URL(rotatedTorSocks(source, env)!).port, "9051");
  // Délai écoulé : l'éviction paresseuse neutralise le backoff…
  assert.equal(torBackoffRemainingMs(source, t0 + d1), 0);
  // …mais `failures` survit : même endpoint évité, palier suivant au 2e échec.
  assert.equal(torFailureCount(source), 1);
  assert.equal(new URL(rotatedTorSocks(source, env)!).port, "9051");
  const d2 = noteTorFailure(source, new Error("circuit"), t0 + d1);
  assert.equal(d2, TOR_BACKOFF_DELAYS.circuit[1]);
  assert.equal(torFailureCount(source), 2);
});

test("les stats excluent une source expirée sans effacer ses échecs", () => {
  const source = "onion:ccw:expire-stats";
  const past = Date.now() - TOR_BACKOFF_DELAYS.circuit[0]! - 1;
  noteTorFailure(source, new Error("circuit"), past);
  const stats = torCircuitStats();
  assert.equal(stats.sources_en_backoff, 0);
  assert.equal(stats.par_source[source], undefined);
  assert.equal(torFailureCount(source), 1);
});

test("sans RADAR_TOR_SOCKS ni liste, aucune URL de circuit n'est fabriquée", () => {
  assert.equal(rotatedTorSocks("onion:ccw:alpha", {}), null);
});
