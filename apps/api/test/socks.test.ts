// Routage Tor des URL `.onion` : reconnaissance, refus immédiat sans proxy,
// et non-régression du chemin clearnet. Aucun accès réseau externe.

import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import net from "node:net";
import { fetchResilient, isOnionUrl, SourceBlockedError } from "../src/collectors/http.js";
import { socksFetch } from "../src/collectors/socks.js";
import { resetTorBackoff } from "../src/collectors/tor/tor-circuit.js";

function withEnvUnset(name: string, fn: () => Promise<void>): Promise<void> {
  const saved = process.env[name];
  delete process.env[name];
  return fn().finally(() => {
    if (saved === undefined) delete process.env[name];
    else process.env[name] = saved;
  });
}

test("isOnionUrl reconnaît les hôtes .onion", () => {
  assert.equal(isOnionUrl("http://abc.onion/"), true);
  assert.equal(isOnionUrl("https://a.b.onion:8080/x"), true);
  assert.equal(isOnionUrl("onion.example"), false);
  assert.equal(isOnionUrl("example.com/?u=x.onion"), false);
});

test("isOnionUrl ignore les URL invalides", () => {
  assert.equal(isOnionUrl("pas une url"), false);
  assert.equal(isOnionUrl(""), false);
});

test("fetchResilient rejette une URL .onion sans proxy, sans aucun dispatch", async () => {
  await withEnvUnset("RADAR_TOR_SOCKS_LIST", () => withEnvUnset("RADAR_TOR_SOCKS", async () => {
    const source = "test:onion:sans-proxy";
    resetTorBackoff(source);
    // Aucun repli clearnet : si un jour la garde saute, le spy le voit.
    const fetchSpy = mock.method(globalThis, "fetch", () => {
      throw new Error("dispatch clearnet interdit pour une URL .onion");
    });
    try {
      await assert.rejects(
        fetchResilient("http://abc.onion/", { source, maxAttempts: 3 }),
        (err: unknown) => {
          assert.ok(err instanceof SourceBlockedError, "refus explicite, pas une erreur réseau");
          assert.equal(err.permanent, true, "refus permanent : aucune tentative réseau");
          assert.match(err.message, /RADAR_TOR_SOCKS/);
          return true;
        },
      );
      assert.equal(fetchSpy.mock.callCount(), 0, "aucun appel fetch, aucun repli clearnet");
    } finally {
      fetchSpy.mock.restore();
      resetTorBackoff(source);
    }
  }));
});

test("fetchResilient refuse loopback et IP privées par défaut", async () => {
  const cas: Array<[string, RegExp]> = [
    ["http://127.0.0.1:9/", /adresse IP non publique refusée/],
    ["http://[::1]:9/", /adresse IP non publique refusée|hôte local refusé/],
    ["http://10.1.2.3/", /adresse IP non publique refusée/],
    ["http://192.168.1.1/", /adresse IP non publique refusée/],
  ];
  for (const [url, motif] of cas) {
    await assert.rejects(
      fetchResilient(url, { timeoutMs: 500, maxAttempts: 1, source: `test:prive:${url}` }),
      motif,
      `${url} doit être refusée avant toute connexion`,
    );
  }
});

test("fetchResilient sert le clearnet via un serveur local", async () => {
  await withEnvUnset("RADAR_TOR_SOCKS", async () => {
    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      res.end("clearnet-ok");
    });
    const { promise: listening, resolve: onListening } = Promise.withResolvers<void>();
    server.listen(0, "127.0.0.1", onListening);
    await listening;
    try {
      const addr = server.address();
      assert.ok(addr !== null && typeof addr === "object", "adresse du serveur local");
      const res = await fetchResilient(`http://127.0.0.1:${addr.port}/ping`, {
        allowPrivate: true,
        timeoutMs: 5000,
        maxAttempts: 1,
      });
      assert.equal(res.status, 200);
      assert.equal(res.text, "clearnet-ok");
      assert.equal(res.notModified, false);
    } finally {
      const { promise: closed, resolve: onClose, reject: onCloseError } =
        Promise.withResolvers<void>();
      server.close((err) => (err ? onCloseError(err) : onClose()));
      await closed;
    }
  });
});

// Budget total partagé (handshake + transfert) : chaque phase dure 350 ms
// (< budget 500 ms) mais ensemble 700 ms > budget. Sans échéance partagée, la
// requête réussirait à ~700 ms (nouveau budget plein après le handshake) ;
// avec, elle doit être rejetée à l'échéance du budget (~500 ms), pas à 2x.
// Délais réels assumés : l'échéance partagée repose sur Date.now() et de vrais
// sockets, les fake timers ne la couvriraient pas (test d'intégration timing).
test("socksFetch : handshake lent + transfert lent rejetés au budget total", async () => {
  const HANDSHAKE_DELAY_MS = 350;
  const RESPONSE_DELAY_MS = 350;
  const BUDGET_MS = 500;

  const target = createServer((_req, res) => {
    res.on("error", () => {});
    setTimeout(() => {
      if (!res.destroyed) {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("slow-ok");
      }
    }, RESPONSE_DELAY_MS);
  });
  const targetListening = Promise.withResolvers<void>();
  target.listen(0, "127.0.0.1", targetListening.resolve);
  await targetListening.promise;
  const targetAddr = target.address();
  assert.ok(targetAddr !== null && typeof targetAddr === "object", "adresse du serveur cible");
  const targetPort = targetAddr.port;

  // Proxy SOCKS5 local minimal : greeting retardé, puis CONNECT relayé.
  const proxySockets = new Set<net.Socket>();
  const proxy = net.createServer((client) => {
    proxySockets.add(client);
    client.on("close", () => proxySockets.delete(client));
    let buf = Buffer.alloc(0);
    let upstream: net.Socket | null = null;
    let stage: "greeting" | "reply" = "greeting";
    client.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (upstream) return; // déjà relayé, pipe() s'en charge
      if (stage === "greeting" && buf.length >= 2 && buf[0] === 0x05) {
        const need = 2 + buf[1];
        if (buf.length < need) return;
        buf = buf.subarray(need);
        stage = "reply";
        setTimeout(() => {
          if (!client.destroyed) client.write(Buffer.from([0x05, 0x00]));
        }, HANDSHAKE_DELAY_MS);
        return;
      }
      // Requête CONNECT : 05 01 00 atyp …
      if (buf.length < 4 || buf[0] !== 0x05) return;
      let addrLen: number;
      if (buf[3] === 0x01) addrLen = 4;
      else if (buf[3] === 0x03) addrLen = 1 + (buf.length >= 5 ? buf[4] : 0);
      else return;
      const need = 4 + addrLen + 2;
      if (buf.length < need) return;
      const port = buf.readUInt16BE(need - 2);
      const reste = buf.subarray(need);
      buf = Buffer.alloc(0);
      upstream = net.connect(port, "127.0.0.1", () => {
        const p = Buffer.alloc(10);
        p[0] = 0x05; p[1] = 0x00; p[3] = 0x01;
        p.set([127, 0, 0, 1], 4);
        p.writeUInt16BE(port, 8);
        client.write(p);
        if (reste.length > 0) upstream!.write(reste);
        upstream!.pipe(client);
        client.pipe(upstream!);
      });
      upstream.on("error", () => client.destroy());
    });
    client.on("error", () => upstream?.destroy());
  });
  const proxyListening = Promise.withResolvers<void>();
  proxy.listen(0, "127.0.0.1", proxyListening.resolve);
  await proxyListening.promise;
  const proxyAddr = proxy.address();
  assert.ok(proxyAddr !== null && typeof proxyAddr === "object", "adresse du proxy local");
  const proxyPort = proxyAddr.port;

  try {
    const start = Date.now();
    await assert.rejects(
      socksFetch(`http://127.0.0.1:${targetPort}/slow`, { host: "127.0.0.1", port: proxyPort }, { timeoutMs: BUDGET_MS }),
      /Timeout.*via SOCKS \(500 ms\)/,
      "rejet à l'échéance du budget total",
    );
    const elapsed = Date.now() - start;
    assert.ok(elapsed >= BUDGET_MS - 50, `rejet prématuré à ${elapsed} ms (< budget ${BUDGET_MS} ms)`);
    assert.ok(elapsed < 620, `rejet à ${elapsed} ms : le budget total (${BUDGET_MS} ms) n'a pas été respecté (2x non partagé = ~700 ms)`);
  } finally {
    for (const s of proxySockets) s.destroy();
    const proxyClosed = Promise.withResolvers<void>();
    proxy.close(() => proxyClosed.resolve());
    await proxyClosed.promise;
    const targetClosed = Promise.withResolvers<void>();
    target.close(() => targetClosed.resolve());
    await targetClosed.promise;
  }
});
