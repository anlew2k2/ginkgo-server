// Derived fields of a run's graph (API 3.4, protocol §14): computed from stored rows, never stored themselves. Attempt
// numbers, result attempts and origins compare timestamps, so they are derived in SQL at PostgreSQL's microsecond
// precision (repositories/graphDerivations.ts); JavaScript dates would collapse times within one millisecond.
import type { StageStatus } from "./vocabulary.ts";

export const RESULT_KINDS = ["synthesis", "blocked_report", "none"] as const;
export type ResultKind = (typeof RESULT_KINDS)[number];

/** `synthesis` for a PASS or NO_OP stage, `blocked_report` for a FAILED stage with a stored report, else `none`. */
export function stageResultKind(stage: { status: StageStatus; result_md: string | null }): ResultKind {
  if (stage.status === "PASS" || stage.status === "NO_OP") return "synthesis";
  if (stage.status === "FAILED" && stage.result_md !== null) return "blocked_report";
  return "none";
}

/**
 * Derivations step and attempt bodies need, keyed by step id (origins, results) and attempt id (numbers):
 * - number: position of the attempt in its step by (started_at, attempt_id), from 1;
 * - result attempt: the step's DONE or NO_OP attempt with the latest finished_at, then started_at, then the smaller
 *   attempt_id (the attempt whose result_md a dependent step reads, protocol §10);
 * - origin: null for DECLARED; for PLAN the same-stage plan step (lowest ordinal); for REPLAN the same-stage DONE
 *   synthesis with the latest updated_at not after this step's created_at, then the lowest ordinal.
 */
export interface GraphDerivations {
  origins: ReadonlyMap<string, string | null>;
  results: ReadonlyMap<string, string>;
  numbers: ReadonlyMap<string, number>;
}
