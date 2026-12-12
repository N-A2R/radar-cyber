import type { ReviewAction, ReviewQueueResponse, ReviewRow as ApiReviewRow } from "../api";
import type { RevueBucket } from "../url-state";

export type RevueDecision = "accepter" | "refuser" | "creer";

export type RevueCandidate = {
  id: number;
  name: string;
  score: number;
  via: string;
  city: string | null;
  dept: string | null;
};

/** Vue locale d'une ligne `/quarantine/queue`, avec les candidats affichés. */
export type RevueRow = Omit<ApiReviewRow, "candidates" | "rejectRule" | "city" | "dept"> & {
  candidates: RevueCandidate[];
  rejectRule: string | null;
  city: string | null;
  dept: string | null;
};

export type RevueQueue = Omit<ReviewQueueResponse, "rows"> & { rows: RevueRow[] };

/**
 * La route `/quarantine/queue` joint les candidats quand elle est enrichie ;
 * sinon le rapprochement serveur est déjà porté par `org`. On n'invente jamais
 * un candidat absent : l'UI affiche ce que le serveur a réellement trouvé.
 */
export function versRevueRow(row: ApiReviewRow): RevueRow {
  const candidats: RevueCandidate[] = row.candidates ?? (
    row.org
      ? [{ id: row.org.id, name: row.org.name, score: row.orgConfidence ?? 0, via: "rapprochement", city: row.org.city, dept: null }]
      : []
  );
  return {
    ...row,
    candidates: candidats,
    rejectRule: row.rejectRule ?? null,
    city: row.city ?? row.org?.city ?? null,
    dept: row.dept ?? null,
  };
}

/** Décisions historiques de l'écran → actions canoniques de la quarantaine. */
export const ACTION_PAR_DECISION: Record<RevueDecision, ReviewAction> = {
  accepter: "promote",
  refuser: "reject",
  creer: "promote",
};

export const LIMIT = 50;
/** Au-delà, la file est déclarée muette : un squelette sans fin n'informe pas. */
export const QUEUE_TIMEOUT_MS = 10_000;
export const BUCKETS: Array<{ value: RevueBucket | ""; label: string }> = [
  { value: "", label: "Toutes" },
  { value: "chaud", label: "Chaud" },
  { value: "tiede", label: "Tiède" },
  { value: "froid", label: "Froid" },
];
export const DECISION_LABEL: Record<RevueDecision, string> = {
  accepter: "Acceptation",
  refuser: "Rejet",
  creer: "Création d'organisation",
};
export type BulkDecision = "accepter" | "refuser";
export const BULK_LABEL: Record<BulkDecision, string> = { accepter: "Acceptations", refuser: "Rejets" };
