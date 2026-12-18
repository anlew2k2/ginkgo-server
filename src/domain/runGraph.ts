// Derived fields of a run's graph (API 3.4, protocol §14): computed from stored rows, never stored themselves.
import type { AttemptStatus, StageStatus, StepSource, StepStatus, StepType } from "./vocabulary.ts";

export const RESULT_KINDS = ["synthesis", "blocked_report", "none"] as const;
export type ResultKind = (typeof RESULT_KINDS)[number];

/** `synthesis` for a PASS or NO_OP stage, `blocked_report` for a FAILED stage with a stored report, else `none`. */
export function stageResultKind(stage: { status: StageStatus; result_md: string | null }): ResultKind {
  if (stage.status === "PASS" || stage.status === "NO_OP") return "synthesis";
  if (stage.status === "FAILED" && stage.result_md !== null) return "blocked_report";
  return "none";
}

export interface GraphAttempt {
  attempt_id: string;
  step_id: string;
  status: AttemptStatus;
  started_at: Date;
  finished_at: Date | null;
}

function byStart(left: GraphAttempt, right: GraphAttempt): number {
  const delta = left.started_at.getTime() - right.started_at.getTime();
  if (delta !== 0) return delta;
  return left.attempt_id < right.attempt_id ? -1 : left.attempt_id > right.attempt_id ? 1 : 0;
}

/** Attempt number: position in its step by (started_at, attempt_id), from 1. Needs every attempt of the step. */
export function attemptNumbers(attempts: readonly GraphAttempt[]): Map<string, number> {
  const counts = new Map<string, number>();
  const numbers = new Map<string, number>();
  for (const attempt of attempts.toSorted(byStart)) {
    const number = (counts.get(attempt.step_id) ?? 0) + 1;
    counts.set(attempt.step_id, number);
    numbers.set(attempt.attempt_id, number);
  }
  return numbers;
}

/** The newest DONE or NO_OP attempt of each step, by (finished_at, started_at), as `stepResult` reads it. */
export function resultAttemptIds(attempts: readonly GraphAttempt[]): Map<string, string> {
  const newest = new Map<string, GraphAttempt>();
  for (const attempt of attempts) {
    if (attempt.status !== "DONE" && attempt.status !== "NO_OP") continue;
    const current = newest.get(attempt.step_id);
    if (current === undefined || newerResult(attempt, current)) newest.set(attempt.step_id, attempt);
  }
  return new Map([...newest].map(([stepId, attempt]) => [stepId, attempt.attempt_id]));
}

function newerResult(candidate: GraphAttempt, current: GraphAttempt): boolean {
  const finished = (candidate.finished_at?.getTime() ?? 0) - (current.finished_at?.getTime() ?? 0);
  if (finished !== 0) return finished > 0;
  return candidate.started_at.getTime() > current.started_at.getTime();
}

export interface GraphStep {
  step_id: string;
  stage_index: number;
  type: StepType;
  source: StepSource;
  status: StepStatus;
  created_at: Date;
  updated_at: Date;
}

/**
 * The step whose completion created each step: null for DECLARED; for PLAN the same-stage plan step; for REPLAN the
 * same-stage DONE synthesis whose latest update is not after this step's creation (it turned DONE, then the replan
 * inserted this step in the same transaction).
 */
export function originStepIds(steps: readonly GraphStep[]): Map<string, string | null> {
  const origins = new Map<string, string | null>();
  for (const step of steps) origins.set(step.step_id, originOf(step, steps));
  return origins;
}

function originOf(step: GraphStep, steps: readonly GraphStep[]): string | null {
  const sameStage = steps.filter((other) => other.stage_index === step.stage_index && other.step_id !== step.step_id);
  if (step.source === "PLAN") return sameStage.find((other) => other.type === "plan")?.step_id ?? null;
  if (step.source !== "REPLAN") return null;
  const candidates = sameStage.filter(
    (other) => other.type === "synthesis" && other.status === "DONE" && other.updated_at.getTime() <= step.created_at.getTime(),
  );
  const latest = candidates.toSorted((left, right) => right.updated_at.getTime() - left.updated_at.getTime())[0];
  return latest?.step_id ?? null;
}
