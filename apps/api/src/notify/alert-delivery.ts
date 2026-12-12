import { ingestQuery } from "../db.js";
import { buildNotificationMessage } from "./notification-content.js";
import { sendSmtpEmail } from "./smtp.js";
import { buildSignedWebhookHeaders } from "./webhook-signature.js";
import { ALERT_SCOPES_REVUE } from "../alert-scope.js";
import { evenementPublicSql } from "../security/tlp.js";

export const MAX_ATTEMPTS = 10;
/** Limite par passage pour ne jamais bloquer la collecte. */
const BATCH_LIMIT = 50;
/** Défaut aligné sur le délai SMTP (`emailTimeoutMs`) pour les envois HTTP. */
const DEFAULT_WEBHOOK_TIMEOUT_MS = 15_000;
/** Corps sérialisé maximal envoyé à un canal externe (64 Kio). Au-delà : échec propre, jamais de JSON tronqué illisible. */
const MAX_REQUEST_BODY_BYTES = 64 * 1024;
/** Réponse lue au plus sur 8 Kio : seul un préfixe sert au message d'erreur (tronqué ensuite à 200 caractères). */
const MAX_RESPONSE_BYTES = 8 * 1024;

/** Même validation que `emailTimeoutMs` : entier borné, sinon le défaut aligné SMTP. Tolère un cfg partiel. */
function validWebhookTimeoutMs(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 120_000
    ? value
    : DEFAULT_WEBHOOK_TIMEOUT_MS;
}

export interface DeliveryConfig {
  webhookUrl?: string;
  /** Secret partagé qui signe le corps exact de chaque webhook (HMAC-SHA256). */
  webhookSecret?: string;
  telegramBotToken?: string;
  telegramChatId?: string;
  /** Base publique du front pour construire un lien d'alerte (optionnel). */
  webBaseUrl?: string;
  /** Canal e-mail : un relais SMTP local suffit, aucun fournisseur payant. */
  emailHost?: string;
  emailPort?: number;
  emailFrom?: string;
  emailTo?: string;
  emailUser?: string;
  emailPassword?: string;
  emailSecure?: boolean;
  /** Délai maximal d'une session SMTP, en millisecondes. */
  emailTimeoutMs?: number;
  /** Délai maximal des appels webhook/Telegram, en millisecondes. */
  webhookTimeoutMs?: number;
}

export interface DeliveryAlert {
  id: number;
  title: string;
  severity: number;
  status: string;
  created_at: Date | string;
  attempts: number;
  webhook_delivered_at: Date | string | null;
  telegram_delivered_at: Date | string | null;
  email_delivered_at: Date | string | null;
  org_name: string | null;
  org_dept: string | null;
  org_kind: string | null;
  source_name: string | null;
  event_title: string | null;
  source_url: string | null;
  /** Guichet national d'orientation (collectivités victimes). */
  url_orientation: string | null;
  actions: string[] | null;
  lien_verifie_le: Date | string | null;
}

export interface DeliveryMessage {
  alertId: number;
  subject: string;
  text: string;
  payload: Record<string, unknown>;
}

export interface DeliveryResult {
  attempted: number;
  delivered: number;
  failed: number;
  abandoned: number;
  skipped: boolean;
}

/** Lit la configuration depuis l'environnement. Aucune valeur par défaut sensible. */
export function readDeliveryConfig(env: NodeJS.ProcessEnv = process.env): DeliveryConfig {
  const webhookUrl = env.RADAR_ALERT_WEBHOOK_URL?.trim() || undefined;
  const webhookSecret = env.RADAR_ALERT_WEBHOOK_SECRET?.trim() || undefined;
  const telegramBotToken = env.RADAR_ALERT_TELEGRAM_BOT_TOKEN?.trim() || undefined;
  const telegramChatId = env.RADAR_ALERT_TELEGRAM_CHAT_ID?.trim() || undefined;
  const webBaseUrl = env.RADAR_WEB_BASE_URL?.trim().replace(/\/+$/, "") || undefined;
  const emailHost = env.RADAR_ALERT_EMAIL_HOST?.trim() || undefined;
  const emailPortRaw = Number(env.RADAR_ALERT_EMAIL_PORT ?? 25);
  const emailPort = Number.isInteger(emailPortRaw) && emailPortRaw > 0 && emailPortRaw <= 65535 ? emailPortRaw : 25;
  const emailFrom = env.RADAR_ALERT_EMAIL_FROM?.trim() || undefined;
  const emailTo = env.RADAR_ALERT_EMAIL_TO?.trim() || undefined;
  const emailUser = env.RADAR_ALERT_EMAIL_USER?.trim() || undefined;
  const emailPassword = env.RADAR_ALERT_EMAIL_PASSWORD?.trim() || undefined;
  const emailSecure = env.RADAR_ALERT_EMAIL_SECURE?.trim().toLowerCase() === "true";
  const emailTimeoutRaw = Number(env.RADAR_ALERT_EMAIL_TIMEOUT_MS ?? 15_000);
  const emailTimeoutMs = Number.isInteger(emailTimeoutRaw) && emailTimeoutRaw >= 100 && emailTimeoutRaw <= 120_000
    ? emailTimeoutRaw : 15_000;
  const webhookTimeoutMs = validWebhookTimeoutMs(
    Number(env.RADAR_ALERT_WEBHOOK_TIMEOUT_MS ?? DEFAULT_WEBHOOK_TIMEOUT_MS),
  );
  return {
    webhookUrl, webhookSecret, telegramBotToken, telegramChatId, webBaseUrl,
    emailHost, emailPort, emailFrom, emailTo, emailUser, emailPassword, emailSecure, emailTimeoutMs, webhookTimeoutMs,
  };
}

/** True quand une destination e-mail et un hôte SMTP sont configurés. */
export function isEmailConfigured(cfg: DeliveryConfig): boolean {
  return Boolean(cfg.emailHost && cfg.emailFrom && cfg.emailTo);
}

/** True si au moins un canal est complètement configuré. */
export function isDeliveryConfigured(cfg: DeliveryConfig = readDeliveryConfig()): boolean {
  // URL sans secret : erreur de configuration déterministe, jamais une
  // tentative vouée au backoff puis à l'abandon après MAX_ATTEMPTS.
  if (cfg.webhookUrl && !cfg.webhookSecret) return false;
  return Boolean(
    cfg.webhookUrl ||
    (cfg.telegramBotToken && cfg.telegramChatId) ||
    isEmailConfigured(cfg),
  );
}

const SELECT_PENDING = `
SELECT
  a.id,
  a.title,
  a.severity,
  a.status,
  a.created_at,
  a.attempts,
  a.webhook_delivered_at,
  a.telegram_delivered_at,
  (to_jsonb(a) ->> 'email_delivered_at')::timestamptz AS email_delivered_at,
  o.name AS org_name,
  o.dept AS org_dept,
  o.kind AS org_kind,
  s.name AS source_name,
  e.title AS event_title,
  COALESCE(e.source_url, s.url) AS source_url,
  a.url_orientation,
  a.actions,
  a.lien_verifie_le
FROM alert a
LEFT JOIN event e ON e.id = a.event_id
LEFT JOIN org o ON o.id = a.org_id
LEFT JOIN source s ON s.id = e.source_id
WHERE a.delivered_at IS NULL
  AND a.status = 'open'
  AND a.attempts < $1
  AND (a.next_attempt_at IS NULL OR a.next_attempt_at <= now())
  AND a.scope <> ALL($3::text[])
  -- Une alerte sans fait n'a pas d'événement à filtrer : sa propre déclaration
  -- TLP fait foi (CLEAR par défaut), comme sur la route /api/alerts.
  AND ((a.event_id IS NULL AND coalesce(a.evidence->>'tlp', 'CLEAR') = 'CLEAR')
       OR ${evenementPublicSql("e")})
ORDER BY a.created_at ASC, a.id ASC
LIMIT $2`;

export async function fetchPendingAlerts(limit = BATCH_LIMIT): Promise<DeliveryAlert[]> {
  const r = await ingestQuery<DeliveryAlert>(SELECT_PENDING, [MAX_ATTEMPTS, limit, [...ALERT_SCOPES_REVUE]]);
  return r.rows;
}

function fmtDate(value: Date | string): string {
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? String(value) : d.toISOString();
}

type OrientationDiffusee = {
  url: string;
  actions: string[];
  verifie_le: string | null;
  dispositif: "national";
};

/**
 * Bloc d'orientation joint à une alerte de collectivité. 17Cyber est un
 * dispositif NATIONAL : `dispositif` le dit explicitement pour qu'aucun
 * consommateur ne le présente comme une source ou un guichet local.
 */
function orientationDiffusee(alert: DeliveryAlert): OrientationDiffusee | null {
  const url = alert.url_orientation?.trim();
  if (alert.org_kind !== "collectivite" || !url) return null;
  return {
    url,
    actions: Array.isArray(alert.actions) ? alert.actions : [],
    verifie_le: alert.lien_verifie_le ? fmtDate(alert.lien_verifie_le) : null,
    dispositif: "national",
  };
}

/** Construit un message lisible et une charge JSON pour un canal externe. */
export function buildDeliveryMessage(alert: DeliveryAlert, cfg: DeliveryConfig = readDeliveryConfig()): DeliveryMessage {
  // Le contenu de base ne lit que des champs structurés et assainit les
  // libellés : un titre d'alerte ou d'événement peut nommer une victime.
  const base = buildNotificationMessage(alert, cfg.webBaseUrl);
  const orientation = orientationDiffusee(alert);
  const lines = [base.text];
  if (orientation) {
    lines.push("", "Réflexe collectivité — 17Cyber (dispositif national) :");
    orientation.actions.forEach((action, i) => lines.push(`${i + 1}) ${action}`));
    lines.push(`Demande d'aide : ${orientation.url}`);
    if (orientation.verifie_le) lines.push(`Lien vérifié le ${orientation.verifie_le} (HTTP 200)`);
  }

  const payload = {
    ...base.payload,
    alert: { ...(base.payload.alert as Record<string, unknown>), orientation },
  };

  return { alertId: base.alertId, subject: base.subject, text: lines.join("\n"), payload };
}

/** Refuse un corps sérialisé >64 Kio avant tout réseau ; l'erreur suit le chemin `markFailed` existant. */
function assertRequestBodyBounded(rawBody: string, channel: string): void {
  const bytes = Buffer.byteLength(rawBody, "utf8");
  if (bytes > MAX_REQUEST_BODY_BYTES) {
    throw new Error(`${channel}: corps sérialisé ${bytes} octets > limite ${MAX_REQUEST_BODY_BYTES}`);
  }
}

/**
 * Lit la réponse par chunks avec compteur, plafonné à 8 Kio, puis annule le
 * reader : un récepteur géant ne fait jamais matérialiser tout le corps.
 */
async function readBoundedResponseText(res: Response): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (total + value.byteLength > MAX_RESPONSE_BYTES) {
        const remaining = MAX_RESPONSE_BYTES - total;
        if (remaining > 0) text += decoder.decode(value.subarray(0, remaining), { stream: true });
        await reader.cancel();
        break;
      }
      total += value.byteLength;
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return text;
  } finally {
    reader.releaseLock();
  }
}

async function sendWebhook(
  url: string,
  payload: Record<string, unknown>,
  secret: string,
  timeoutMs?: number,
): Promise<void> {
  // Le corps est sérialisé une seule fois : la signature porte sur les octets
  // réellement envoyés, pas sur une seconde sérialisation.
  const rawBody = JSON.stringify(payload);
  assertRequestBodyBounded(rawBody, "webhook");
  const res = await fetch(url, {
    method: "POST",
    headers: buildSignedWebhookHeaders(secret, rawBody),
    body: rawBody,
    signal: AbortSignal.timeout(validWebhookTimeoutMs(timeoutMs)),
  });
  if (!res.ok) {
    const body = await readBoundedResponseText(res).catch(() => "");
    throw new Error(`webhook HTTP ${res.status}${body ? `: ${body.slice(0, 200)}` : ""}`);
  }
}

async function sendTelegram(
  botToken: string,
  chatId: string,
  text: string,
  timeoutMs?: number,
): Promise<void> {
  const url = `https://api.telegram.org/bot${botToken}/sendMessage`;
  const rawBody = JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true });
  assertRequestBodyBounded(rawBody, "telegram");
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: rawBody,
    signal: AbortSignal.timeout(validWebhookTimeoutMs(timeoutMs)),
  });
  // Une seule lecture bornée sert l'erreur HTTP comme la réponse 200.
  const body = await readBoundedResponseText(res).catch(() => "");
  if (!res.ok) {
    throw new Error(`telegram HTTP ${res.status}${body ? `: ${body.slice(0, 200)}` : ""}`);
  }
  // Telegram peut répondre 200 avec ok=false — et un 200 non-JSON (portail
  // captif, proxy) ne prouve aucune livraison : seul ok=true fait foi.
  let json: { ok?: boolean; description?: string } | null = null;
  try {
    json = body ? (JSON.parse(body) as { ok?: boolean; description?: string }) : null;
  } catch {
    json = null;
  }
  if (!json || json.ok !== true) {
    throw new Error(`telegram: ${json?.description ?? "réponse invalide (ok absent)"}`);
  }
}

function truncateError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.slice(0, 1000);
}

/** Délai de reprise exponentiel (1, 2, 4… min, plafonné à 60 min). */
function backoffDelayMs(attempts: number): number {
  const minutes = Math.min(60, 2 ** Math.max(0, attempts - 1));
  return minutes * 60 * 1000;
}

async function markDelivered(id: number): Promise<void> {
  await ingestQuery(
    `UPDATE alert
     SET delivered_at = now(), attempts = attempts + 1, last_error = NULL, next_attempt_at = NULL, updated_at = now()
     WHERE id = $1`,
    [id],
  );
}

async function markChannelDelivered(
  id: number,
  channel: "webhook" | "telegram" | "email",
): Promise<void> {
  const column =
    channel === "webhook"
      ? "webhook_delivered_at"
      : channel === "telegram"
        ? "telegram_delivered_at"
        : "email_delivered_at";
  await ingestQuery(
    `UPDATE alert SET ${column} = now(), updated_at = now() WHERE id = $1`,
    [id],
  );
}

async function markFailed(id: number, attemptsBefore: number, error: string): Promise<{ abandoned: boolean }> {
  const attempts = attemptsBefore + 1;
  const abandoned = attempts >= MAX_ATTEMPTS;
  const next = abandoned ? null : new Date(Date.now() + backoffDelayMs(attempts)).toISOString();
  await ingestQuery(
    `UPDATE alert
     SET attempts = $2, last_error = $3, next_attempt_at = $4, updated_at = now()
     WHERE id = $1`,
    [id, attempts, error, next],
  );
  return { abandoned };
}

/** Une alerte acquittée entre la lecture du lot et l'envoi ne part pas. */
async function alertStillOpen(id: number): Promise<boolean> {
  const r = await ingestQuery<{ status: string }>("SELECT status FROM alert WHERE id = $1", [id]);
  return r.rows[0]?.status === "open";
}

/**
 * Diffuse un lot d'alertes en attente vers les canaux configurés.
 * Ne lève jamais : un échec réseau est enregistré sur l'alerte, jamais propagé.
 */
export async function deliverPendingAlerts(
  log: (msg: string) => void = () => undefined,
  opts?: { cfg?: DeliveryConfig; limit?: number },
): Promise<DeliveryResult> {
  const cfg = opts?.cfg ?? readDeliveryConfig();
  if (!isDeliveryConfigured(cfg)) {
    return { attempted: 0, delivered: 0, failed: 0, abandoned: 0, skipped: true };
  }

  let alerts: DeliveryAlert[] = [];
  try {
    alerts = await fetchPendingAlerts(opts?.limit ?? BATCH_LIMIT);
  } catch (err) {
    log(`diffusion alertes : lecture impossible (${truncateError(err)})`);
    return { attempted: 0, delivered: 0, failed: 0, abandoned: 0, skipped: false };
  }

  const result: DeliveryResult = { attempted: 0, delivered: 0, failed: 0, abandoned: 0, skipped: false };
  for (const alert of alerts) {
    result.attempted++;
    if (!(await alertStillOpen(alert.id))) {
      log(`diffusion alerte #${alert.id} ignorée : statut non ouvert`);
      continue;
    }
    const msg = buildDeliveryMessage(alert, cfg);
    try {
      let webhookOk = Boolean(alert.webhook_delivered_at);
      let telegramOk = Boolean(alert.telegram_delivered_at);
      let emailOk = Boolean(alert.email_delivered_at);
      let interrupted = false;
      // Un canal en échec n'empêche pas les autres : les horodatages sont par
      // canal, et la première erreur est rejouée après la boucle pour passer
      // par le chemin markFailed (retry/abandon).
      let channelError: string | null = null;
      if (cfg.webhookUrl && !webhookOk) {
        if (!(await alertStillOpen(alert.id))) {
          interrupted = true;
        } else {
          try {
            await sendWebhook(cfg.webhookUrl, msg.payload, cfg.webhookSecret ?? "", cfg.webhookTimeoutMs);
            await markChannelDelivered(alert.id, "webhook");
            webhookOk = true;
          } catch (err) {
            channelError ??= truncateError(err);
          }
        }
      }
      if (cfg.telegramBotToken && cfg.telegramChatId && !telegramOk) {
        if (!(await alertStillOpen(alert.id))) {
          interrupted = true;
        } else {
          try {
            await sendTelegram(cfg.telegramBotToken, cfg.telegramChatId, msg.text, cfg.webhookTimeoutMs);
            await markChannelDelivered(alert.id, "telegram");
            telegramOk = true;
          } catch (err) {
            channelError ??= truncateError(err);
          }
        }
      }
      if (isEmailConfigured(cfg) && !emailOk) {
        if (!(await alertStillOpen(alert.id))) {
          interrupted = true;
        } else {
          try {
            await sendSmtpEmail(
              {
                host: cfg.emailHost as string,
                port: cfg.emailPort ?? 25,
                from: cfg.emailFrom as string,
                to: cfg.emailTo as string,
                user: cfg.emailUser,
                password: cfg.emailPassword,
                secure: cfg.emailSecure,
                timeoutMs: cfg.emailTimeoutMs,
              },
              msg.subject,
              msg.text,
            );
            await markChannelDelivered(alert.id, "email");
            emailOk = true;
          } catch (err) {
            channelError ??= truncateError(err);
          }
        }
      }
      if (interrupted) {
        log(`diffusion alerte #${alert.id} interrompue : statut modifié pendant le lot`);
        result.failed++;
        continue;
      }
      if (channelError) throw new Error(channelError);
      const allOk =
        (cfg.webhookUrl ? webhookOk : true) &&
        (cfg.telegramBotToken && cfg.telegramChatId ? telegramOk : true) &&
        (isEmailConfigured(cfg) ? emailOk : true);
      if (allOk) {
        await markDelivered(alert.id);
        result.delivered++;
      } else {
        result.failed++;
      }
    } catch (err) {
      const error = truncateError(err);
      try {
        const { abandoned } = await markFailed(alert.id, alert.attempts, error);
        result.failed++;
        if (abandoned) {
          result.abandoned++;
          log(`diffusion alerte #${alert.id} abandonnée après ${MAX_ATTEMPTS} tentatives : ${error}`);
        }
      } catch (dbErr) {
        // Ne jamais interrompre la boucle ni la collecte.
        result.failed++;
        log(`diffusion alerte #${alert.id} : échec envoi et marquage (${error} / ${truncateError(dbErr)})`);
      }
    }
  }

  if (result.attempted > 0) {
    log(
      `diffusion alertes : ${result.delivered} diffusée(s), ${result.failed} échec(s), ${result.abandoned} abandonnée(s) sur ${result.attempted}`,
    );
  }
  return result;
}

/** Dry-run : sélectionne des alertes et renvoie les messages sans envoyer ni modifier la base. */
export async function previewAlertDeliveries(
  limit = 3,
  cfg: DeliveryConfig = readDeliveryConfig(),
): Promise<DeliveryMessage[]> {
  const alerts = await fetchPendingAlerts(limit);
  return alerts.map((a) => buildDeliveryMessage(a, cfg));
}
