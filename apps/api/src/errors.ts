/**
 * Format unique des erreurs HTTP de l'API : { error: { code, message, details } }.
 *
 * Les routes lèvent des `ApiError` au lieu d'envoyer elles-mêmes un payload ;
 * `installErrorHandler` centralise la sérialisation, les erreurs inattendues
 * (500) et les routes inconnues (404). Les codes Postgres connus sont traduits
 * ici pour ne pas laisser fuir un statut ou un payload brut.
 */
import type { FastifyInstance, FastifyReply } from "fastify";
import { ZodError } from "zod";

export type ErrorBody = { error: { code: string; message: string; details: unknown } };

const CODE_BY_STATUS: Record<number, string> = {
  400: "BAD_REQUEST",
  401: "UNAUTHORIZED",
  403: "FORBIDDEN",
  404: "NOT_FOUND",
  409: "CONFLICT",
  422: "UNPROCESSABLE_ENTITY",
  429: "RATE_LIMIT_EXCEEDED",
  500: "INTERNAL_ERROR",
  503: "SERVICE_UNAVAILABLE",
};

export class ApiError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details: unknown;

  constructor(statusCode: number, message: string, options: { code?: string; details?: unknown } = {}) {
    super(message);
    this.name = "ApiError";
    this.statusCode = statusCode;
    this.code = options.code ?? CODE_BY_STATUS[statusCode] ?? "ERROR";
    this.details = options.details ?? null;
  }
}

export function badRequest(message: string, details?: unknown, code?: string): ApiError {
  return new ApiError(400, message, { code, details });
}
export function unauthorized(message = "unauthorized", details?: unknown): ApiError {
  return new ApiError(401, message, { details });
}
export function forbidden(message = "forbidden", details?: unknown): ApiError {
  return new ApiError(403, message, { details });
}
export function notFound(message = "not found", details?: unknown): ApiError {
  return new ApiError(404, message, { details });
}
export function conflict(message: string, details?: unknown, code?: string): ApiError {
  return new ApiError(409, message, { code, details });
}
export function unprocessable(message: string, details?: unknown, code?: string): ApiError {
  return new ApiError(422, message, { code, details });
}
export function serviceUnavailable(message: string, details?: unknown): ApiError {
  return new ApiError(503, message, { details });
}

type PgError = { code?: unknown; constraint?: unknown; detail?: unknown };

/** Détail réservé au journal serveur : jamais sérialisé dans la réponse. */
const PG_DETAILS = Symbol("pgDetails");

/**
 * 23505 = unicité violée, 23503 = référence absente (inchangés).
 * Codes client (22P02/22007/22003/23502/23514) -> 422 ; transitoires
 * (57014, 53300, classe 08xxx) -> 503.
 */
function fromPostgres(error: object): ApiError | null {
  const { code, constraint, detail } = error as PgError;
  if (typeof code !== "string") return null;
  let apiError: ApiError | null = null;
  switch (code) {
    case "23505":
      apiError = conflict("doublon : contrainte d'unicité violée", undefined, "DUPLICATE_KEY");
      break;
    case "23503":
      apiError = unprocessable("référence invalide : clé étrangère violée", undefined, "FOREIGN_KEY_VIOLATION");
      break;
    case "22P02":
      apiError = unprocessable("valeur invalide : représentation texte incorrecte", undefined, "INVALID_VALUE");
      break;
    case "22007":
      apiError = unprocessable("valeur invalide : format de date/heure incorrect", undefined, "INVALID_DATETIME");
      break;
    case "22003":
      apiError = unprocessable("valeur invalide : nombre hors limites", undefined, "NUMERIC_OUT_OF_RANGE");
      break;
    case "23502":
      apiError = unprocessable("valeur invalide : colonne obligatoire absente", undefined, "NOT_NULL_VIOLATION");
      break;
    case "23514":
      apiError = unprocessable("valeur invalide : contrainte de contrôle violée", undefined, "CHECK_VIOLATION");
      break;
    case "57014":
      apiError = serviceUnavailable("délai dépassé : requête annulée");
      break;
    case "53300":
      apiError = serviceUnavailable("base de données indisponible : trop de connexions");
      break;
    default:
      if (code.startsWith("08")) {
        apiError = serviceUnavailable("base de données indisponible : erreur de connexion");
      }
      break;
  }
  if (apiError === null) return null;
  Object.defineProperty(apiError, PG_DETAILS, {
    value: { code, constraint: constraint ?? null, detail: detail ?? null },
  });
  return apiError;
}

function toApiError(error: unknown): ApiError {
  if (error instanceof ApiError) return error;
  if (error instanceof ZodError) {
    return badRequest("invalid input", error.issues.map((i) => ({ path: i.path.join("."), message: i.message })));
  }
  if (typeof error === "object" && error !== null) {
    const pg = fromPostgres(error);
    if (pg) return pg;
    const candidate = error as { statusCode?: unknown; message?: unknown; validation?: unknown };
    if (typeof candidate.statusCode === "number" && candidate.statusCode >= 400 && candidate.statusCode < 600) {
      return new ApiError(candidate.statusCode,
        typeof candidate.message === "string" ? candidate.message : "erreur HTTP",
        { details: candidate.validation ?? null });
    }
  }
  return new ApiError(500, "internal server error");
}

function errorBody(error: ApiError): ErrorBody {
  return { error: { code: error.code, message: error.message, details: error.details } };
}

/** Installé sur l'instance racine : couvre aussi les plugins de routes. */
export function installErrorHandler(app: FastifyInstance): void {
  app.setErrorHandler((error, request, reply) => {
    // Fastify v5 n'expose pas `hijacked` dans les types (`sent` le couvre en
    // runtime) : lecture défensive pour les replies détournés hors `sent`.
    const { hijacked } = reply as unknown as { hijacked?: boolean };
    if (hijacked) {
      // La socket appartient au détenteur du raw (SSE, websocket) : on ne la
      // détruit pas sous ses pieds, on consigne seulement.
      request.log.error({ err: error }, "réponse détournée (hijack) : erreur consignée sans toucher à la socket");
      return;
    }
    if (reply.sent) {
      // Envoi peut-être encore en cours de flush : couper la connexion
      // tronquerait un corps déjà généré.
      request.log.error({ err: error }, "réponse déjà envoyée : erreur consignée sans second envoi");
      return;
    }
    const apiError = toApiError(error);
    const pgDetails = Object.getOwnPropertyDescriptor(apiError, PG_DETAILS)?.value;
    if (pgDetails !== undefined) {
      request.log.warn({ pg: pgDetails }, "détail PostgreSQL consigné côté serveur uniquement");
    }
    if (apiError.statusCode >= 500) request.log.error({ err: error }, apiError.message);
    reply.code(apiError.statusCode).send(errorBody(apiError));
  });
  app.setNotFoundHandler((request, reply) => {
    reply.code(404).send(errorBody(notFound(`route inconnue : ${request.method} ${request.url}`)));
  });
}
