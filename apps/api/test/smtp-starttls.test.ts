/**
 * SMTP : jamais d'authentification en clair. Un serveur qui n'annonce pas
 * STARTTLS (downgrade possible) doit être refusé dès que des identifiants
 * sont configurés. Serveur SMTP factice local, aucun réseau externe.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { sendSmtpEmail } from "../src/notify/smtp.js";

function fauxServeur(annonceStarttls: boolean) {
  const socket = net.createServer((connexion) => {
    let tampon = "";
    connexion.write("220 faux SMTP\r\n");
    connexion.on("data", (morceau) => {
      tampon += morceau.toString("utf8");
      let fin: number;
      while ((fin = tampon.indexOf("\r\n")) >= 0) {
        const ligne = tampon.slice(0, fin);
        tampon = tampon.slice(fin + 2);
        if (/^EHLO|^HELO/.test(ligne)) {
          connexion.write(`250-localhost\r\n${annonceStarttls ? "250-STARTTLS\r\n" : ""}250 AUTH PLAIN LOGIN\r\n`);
        } else if (/^AUTH/i.test(ligne)) {
          connexion.write("235 accepté\r\n");
        } else if (/^QUIT/.test(ligne)) {
          connexion.write("221 bye\r\n");
          connexion.end();
        } else {
          connexion.write("250 ok\r\n");
        }
      }
    });
  });
  return socket;
}

async function envoyer(annonceStarttls: boolean): Promise<string> {
  const serveur = fauxServeur(annonceStarttls);
  const pret = Promise.withResolvers<number>();
  serveur.listen(0, "127.0.0.1", () => pret.resolve((serveur.address() as net.AddressInfo).port));
  const port = await pret.promise;
  let authVu = false;
  serveur.on("connection", (c) => c.on("data", (d) => { if (/AUTH/i.test(d.toString())) authVu = true; }));
  try {
    await sendSmtpEmail(
      { host: "127.0.0.1", port, from: "a@exemple.test", to: "b@exemple.test", user: "radar", password: "secret-x", timeoutMs: 2000 },
      "sujet",
      "corps",
    );
    return `envoyé auth=${authVu}`;
  } catch (error) {
    return `refusé: ${error instanceof Error ? error.message : String(error)} auth=${authVu}`;
  } finally {
    const ferme = Promise.withResolvers<void>();
    serveur.close(() => ferme.resolve());
    await ferme.promise;
  }
}

test("SMTP sans STARTTLS : l'authentification en clair est refusée", async () => {
  const resultat = await envoyer(false);
  assert.match(resultat, /^refusé: .*STARTTLS/);
  assert.match(resultat, /auth=false/, "aucun AUTH ne part sur le fil");
});
