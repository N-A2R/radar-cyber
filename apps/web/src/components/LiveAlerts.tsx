import { useEffect, useRef } from "react";
import type { LiveAlert } from "../api";
import "./live-alerts.css";
import { Banner, type BannerStatus } from "@astryxdesign/core/Banner";
import { Badge } from "@astryxdesign/core/Badge";
import { useAnnounce } from "@astryxdesign/core/hooks";
import { Button } from "@astryxdesign/core/Button";

/**
 * Bandeau d'alertes en direct — les alertes « tombent » dans le dashboard
 * existant, sans nouvel écran principal. Le flux SSE est souscrit une seule
 * fois par `connectLiveAlerts` (qui ne dépend pas de React, donc testable).
 */

/** Alertes gardées en mémoire pour le bandeau (les plus récentes d'abord). */
export const LIVE_ALERT_LIMIT = 50;

/** Relatif et lisible : une alerte sans date n'invente pas un âge. */
export function formatAgo(iso: string, now: number = Date.now()): string {
  if (!iso) return "—";
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return "—";
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 60) return "à l'instant";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `il y a ${minutes} min`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `il y a ${hours} h`;
  return `il y a ${Math.round(hours / 24)} j`;
}

/** Une charge utile SSE n'est acceptée que si elle porte les champs utiles. */
export function parseLiveAlert(raw: string): LiveAlert | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  // Objet JSON vérifié juste au-dessus : le cast ne fait que typer les champs.
  const row = value as Record<string, unknown>;
  if (typeof row.id !== "number" || !Number.isFinite(row.id)) return null;
  if (typeof row.title !== "string") return null;
  if (typeof row.severity !== "number" || !Number.isFinite(row.severity)) return null;
  const nullableNumber = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
  return {
    id: row.id,
    rule_id: typeof row.rule_id === "string" ? row.rule_id : "",
    title: row.title,
    severity: row.severity,
    status: typeof row.status === "string" ? row.status : "open",
    event_id: nullableNumber(row.event_id),
    indicator_id: nullableNumber(row.indicator_id),
    org_id: nullableNumber(row.org_id),
    scope: typeof row.scope === "string" ? row.scope : null,
    created_at: typeof row.created_at === "string" ? row.created_at : "",
  };
}

/** Ajout en tête, sans doublon, avec plafond : idempotent par `id`. */
export function addLiveAlert(list: LiveAlert[], alert: LiveAlert, limit = LIVE_ALERT_LIMIT): LiveAlert[] {
  return [alert, ...list.filter((a) => a.id !== alert.id)].slice(0, limit);
}

/**
 * Le cookie de session `radar_session` (HttpOnly, SameSite=Strict, Path=/api)
 * est envoyé automatiquement par EventSource sur une URL same-origin. Aucun
 * jeton ne transite par la query string, où il serait journalisé.
 */
export type LiveAlertStreamOptions = {
  onAlert: (alert: LiveAlert) => void;
  onConnection?: (connected: boolean) => void;
};

/**
 * Plus grands `id` reçus depuis l'ouverture de la session, toutes
 * reconnexions du flux confondues. Le serveur émet alertes et événements
 * par `id` croissant (même invariant que `addLiveAlert`), donc le dernier
 * reçu est le max ; le `Math.max` au point de réception garde le curseur
 * sain même si un message tardif ou rejoué arrivait avec un `id` inférieur.
 * Réinitialisés par `close()` : une nouvelle session ne repart jamais sur
 * le curseur de la précédente.
 */
let dernierAlertIdRecu = 0;
let dernierEventIdRecu = 0;

/**
 * Abonnement au canal `alert` de `/api/stream`. Le shell garde la main sur les
 * autres canaux (`event: new`) via `addEventListener` ; un seul EventSource par
 * session. Retourne aussi `close`, appelé au démontage ou au changement de jeton.
 *
 * Reconnexion : le flux est recréé (backoff borné) en repartant des curseurs
 * connus — `sinceAlertId` pour les alertes, `sinceId` pour les événements
 * `new` observés via `addEventListener` — afin de rejouer ce qui a été émis
 * pendant l'interruption ; avant le premier message, l'URL nue laisse le
 * serveur partir du plus récent. `close()` termine la session et remet les
 * curseurs module-globals à zéro.
 */
export function connectLiveAlerts({ onAlert, onConnection }: LiveAlertStreamOptions) {
  // EventSource.CLOSED vaut 2 ; repli littéral si le global ne l'expose pas
  // (faux EventSource de test) — jamais `undefined`, qui matcherait un
  // readyState absent et déclencherait une recréation parasite.
  const closedState = typeof EventSource.CLOSED === "number" ? EventSource.CLOSED : 2;
  let closed = false;
  let stream: EventSource | null = null;
  let timer: number | null = null;
  let attempt = 0;
  // Listeners du shell (`event: new`…) : réappliqués à chaque stream recréé.
  const extraListeners: { type: string; cb: (raw: MessageEvent) => void }[] = [];

  const openStream = (): void => {
    if (closed) return;
    // cookie radar_session : aucun jeton dans l'URL, aucun en-tête à poser.
    const params: string[] = [];
    if (dernierEventIdRecu > 0) params.push(`sinceId=${dernierEventIdRecu}`);
    if (dernierAlertIdRecu > 0) params.push(`sinceAlertId=${dernierAlertIdRecu}`);
    const url = params.length > 0 ? `/api/stream?${params.join("&")}` : "/api/stream";
    const current = new EventSource(url);
    stream = current;
    // Un flux ouvert mais silencieux est un flux sain : le badge « en
    // direct » ne doit pas dépendre du prochain payload pour s'allumer.
    current.onopen = () => {
      if (closed || stream !== current) return;
      attempt = 0;
      onConnection?.(true);
    };
    current.onerror = () => {
      if (closed || stream !== current) return;
      onConnection?.(false);
      // CONNECTING : le retry natif rejoue l'URL figée ; le drop ci-dessous
      // couvre le rejeu. CLOSED seulement : on referme et on recrée.
      if (current.readyState !== closedState) return;
      current.close();
      stream = null;
      if (timer !== null) return;
      const base = Math.min(30_000, 1_000 * 2 ** attempt);
      attempt += 1;
      const jitter = Math.floor(Math.random() * base * 0.2);
      const delay = Math.min(30_000, base + jitter);
      timer = window.setTimeout(() => {
        timer = null;
        openStream();
      }, delay);
    };
    current.addEventListener("alert", (raw) => {
      if (closed || stream !== current) return;
      // MessageEvent SSE : `data` est une chaîne, même si le DOM la type mal.
      const message = raw as MessageEvent<string>;
      const alert = parseLiveAlert(message.data);
      if (!alert) {
        // Charge illisible : on journalise, sans marquer le flux connecté —
        // un badge « en direct » sur un payload inexploitable serait un mensonge.
        console.error("LiveAlerts : charge utile SSE `alert` invalide, ignorée");
        return;
      }
      // Rejeu après recréation : un id déjà livré ne doit jamais recompter.
      if (alert.id <= dernierAlertIdRecu) return;
      dernierAlertIdRecu = alert.id;
      onConnection?.(true);
      onAlert(alert);
    });
    for (const listener of extraListeners) attach(current, listener);
  };

  const attach = (target: EventSource, { type, cb }: { type: string; cb: (raw: MessageEvent) => void }): void => {
    target.addEventListener(type, (raw) => {
      if (closed || stream !== target) return;
      if (type === "new") {
        // Dernier événement connu : transmis en `sinceId` à la recréation.
        try {
          const row = JSON.parse((raw as MessageEvent<string>).data) as Record<string, unknown>;
          const id = Number(row?.id);
          if (Number.isFinite(id) && id > 0) dernierEventIdRecu = Math.max(dernierEventIdRecu, id);
        } catch {
          // Charge illisible : le handler du shell tranchera, curseur intact.
        }
      }
      cb(raw as MessageEvent);
    });
  };

  openStream();

  return {
    addEventListener: (type: string, cb: (raw: MessageEvent) => void) => {
      extraListeners.push({ type, cb });
      if (stream) attach(stream, { type, cb });
    },
    close: () => {
      // Fermé d'abord : tout handler tardif (déjà en file) est ignoré ensuite.
      if (closed) return;
      closed = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      stream?.close();
      stream = null;
      // Fin de session : la suivante repart du curseur du serveur, pas du nôtre.
      dernierAlertIdRecu = 0;
      dernierEventIdRecu = 0;
    },
  };
}

/** Bip court, sans fichier audio : deux oscillateurs, 120 ms, niveau bas. */
function beep(severity: number): void {
  try {
    const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctx) return;
    const ctx = new Ctx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "sine";
    osc.frequency.value = severity >= 5 ? 880 : 660;
    gain.gain.value = 0.04;
    osc.connect(gain).connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.12);
    osc.onended = () => void ctx.close();
  } catch {
    // Audio refusé par le navigateur : le visuel suffit.
  }
}

export default function LiveAlerts({
  alerts,
  unseen,
  soundOn,
  onToggleSound,
  onOpenAlerts,
  onDismiss,
}: {
  alerts: LiveAlert[];
  unseen: number;
  soundOn: boolean;
  onToggleSound: () => void;
  onOpenAlerts: () => void;
  onDismiss: () => void;
}) {
  const latest = alerts[0] ?? null;
  const lastSeen = useRef<number | null>(null);
  const announce = useAnnounce({ hasReplace: true });
  useEffect(() => {
    if (!latest) return;
    // Première alerte déjà présente au montage : on n'annonce pas un passé.
    if (lastSeen.current === null) {
      lastSeen.current = latest.id;
      return;
    }
    if (latest.id === lastSeen.current) return;
    lastSeen.current = latest.id;
    // Banner ne porte pas de région live : l'annonce passe par le nœud dédié
    // d'Astryx, une seule fois, et la sévérité 5 interrompt l'utilisateur.
    announce(`Alerte de sévérité ${latest.severity} : ${latest.title}`, latest.severity >= 5 ? "assertive" : "polite");
    if (soundOn && latest.severity >= 4) beep(latest.severity);
  }, [latest, soundOn, announce]);

  const status: BannerStatus =
    latest === null ? "info" : latest.severity >= 5 ? "error" : latest.severity >= 4 ? "warning" : "info";

  return (
    <Banner
      status={status}
      className="live-alerts__banner"
      container="section"
      title={
        latest ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            label={latest.title}
            className="live-alerts__hit"
            data-level={String(latest.severity)}
            onClick={onOpenAlerts}
          >
            <span className="live-alerts__dot" aria-hidden="true" />
            <span className="live-alerts__sev">S{latest.severity}</span>
            <span className="live-alerts__title">{latest.title}</span>
            <span className="live-alerts__meta">
              {latest.org_id !== null ? `organisation #${latest.org_id}` : latest.rule_id} · {formatAgo(latest.created_at)}
            </span>
            {unseen > 1 ? <span className="live-alerts__more">+{unseen - 1}</span> : null}
          </Button>
        ) : (
          "aucune alerte en direct pour l'instant"
        )
      }
      endContent={
        <>
          <Badge label="en direct" className="live-alerts__badge" />
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="live-alerts__sound"
            label={soundOn ? "Son activé" : "Son coupé"}
            tooltip="Son pour les alertes de sévérité 4 et 5"
            onClick={onToggleSound}
          >
            {soundOn ? "Son activé" : "Son coupé"}
          </Button>
        </>
      }
      isDismissable={latest !== null}
      dismissLabel="Masquer la bannière d'alerte"
      onDismiss={onDismiss}
      data-testid="live-alerts"
      data-empty={latest === null ? "true" : "false"}
    />
  );
}
