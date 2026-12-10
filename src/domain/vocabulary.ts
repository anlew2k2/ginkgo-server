// Shared vocabulary (T1) and status sets of docs/protocol.md §3. The migration's CHECK constraints mirror these.

export const PRIORITIES = ["high", "medium", "low"] as const;
export type Priority = (typeof PRIORITIES)[number];

export const WORKER_MODES = ["personal", "share"] as const;
export type WorkerMode = (typeof WORKER_MODES)[number];

export const TASK_STATUSES = ["TODO", "IN_PROGRESS", "WAITING_FOR_HITL", "CANCELLING", "DONE", "FAILED", "CANCELLED"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const RUN_STATUSES = ["RUNNING", "WAITING_FOR_HITL", "CANCELLING", "DONE", "FAILED", "CANCELLED"] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];
export const TERMINAL_RUN_STATUSES: readonly RunStatus[] = ["DONE", "FAILED", "CANCELLED"];
export const ACTIVE_RUN_STATUSES: readonly RunStatus[] = ["RUNNING", "WAITING_FOR_HITL", "CANCELLING"];

export const STAGE_STATUSES = ["PENDING", "RUNNING", "PASS", "NO_OP", "FAILED", "CANCELLED"] as const;
export type StageStatus = (typeof STAGE_STATUSES)[number];

export const STEP_STATUSES = ["PENDING", "READY", "RUNNING", "WAITING_FOR_HITL", "DONE", "NO_OP", "FAILED", "CANCELLED"] as const;
export type StepStatus = (typeof STEP_STATUSES)[number];

export const STEP_TYPES = ["plan", "task", "synthesis", "resolve"] as const;
export type StepType = (typeof STEP_TYPES)[number];

export const STEP_SOURCES = ["DECLARED", "PLAN", "REPLAN", "RESOLVE"] as const;
export type StepSource = (typeof STEP_SOURCES)[number];

export const MERGE_STATES = ["NONE", "PENDING", "MERGED", "CONFLICT", "ABANDONED"] as const;
export type MergeStateName = (typeof MERGE_STATES)[number];

export const ATTEMPT_KINDS = ["STEP", "MERGE"] as const;
export type AttemptKind = (typeof ATTEMPT_KINDS)[number];

export const ATTEMPT_STATUSES = ["RUNNING", "DONE", "NO_OP", "NEEDS_HUMAN", "FAILED", "CANCELLED", "LEASE_LOST"] as const;
export type AttemptStatus = (typeof ATTEMPT_STATUSES)[number];

export const OUTCOMES = ["DONE", "NO_OP", "NEEDS_HUMAN", "FAILED", "CANCELLED"] as const;
export type Outcome = (typeof OUTCOMES)[number];

export const FAILURE_CAUSES = [
  "PROVIDER",
  "INVALID_OUTPUT",
  "TIMEOUT",
  "GIT",
  "HARNESS",
  "NO_ACCESS",
  "START_COMMIT_MISSING",
  "INTEGRATION_DIVERGED",
] as const;
export type FailureCause = (typeof FAILURE_CAUSES)[number];

/** Causes that count against `step_attempts` (protocol §8). */
export const COUNTED_CAUSES: readonly FailureCause[] = ["PROVIDER", "INVALID_OUTPUT", "TIMEOUT", "GIT", "HARNESS"];

/** Reasons stored on a run. */
export const RUN_REASONS = [
  "STEP_ATTEMPTS_EXHAUSTED",
  "START_COMMIT_MISSING",
  "INTEGRATION_DIVERGED",
  "MERGE_FAILED",
  "CANCELLED_BY_USER",
  "BRANCH_DELIVERED",
] as const;
export type RunReason = (typeof RUN_REASONS)[number];

/** Reasons a task reports: the run reasons plus the derived ones. */
export type ReasonCode = RunReason | "NO_ELIGIBLE_WORKER" | "WAITING_FOR_ANSWER";

export const NOTIFICATION_EVENTS = ["QUESTION_OPENED", "RUN_DONE", "RUN_FAILED", "RUN_CANCELLED"] as const;
export type NotificationEvent = (typeof NOTIFICATION_EVENTS)[number];

export function isTerminalRun(status: RunStatus): boolean {
  return TERMINAL_RUN_STATUSES.includes(status);
}

export function isActiveRun(status: RunStatus): boolean {
  return ACTIVE_RUN_STATUSES.includes(status);
}

/** Task status derived from the newest run (K2). */
export function taskStatusOf(runStatus: RunStatus | null): TaskStatus {
  if (runStatus === null) return "TODO";
  return runStatus === "RUNNING" ? "IN_PROGRESS" : runStatus;
}

/** Step statuses that end a step for readiness and fan-out. */
export function isStepFinished(status: StepStatus): boolean {
  return status === "DONE" || status === "NO_OP" || status === "FAILED" || status === "CANCELLED";
}
