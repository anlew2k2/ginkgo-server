// Shared vocabulary (T1) and status sets of docs/protocol.md §3. The migration's CHECK constraints mirror these.

export const PRIORITIES = ["high", "medium", "low"] as const;
export type Priority = (typeof PRIORITIES)[number];

export const WORKER_MODES = ["personal", "share"] as const;
export type WorkerMode = (typeof WORKER_MODES)[number];

export const TASK_STATUSES = ["TODO", "IN_PROGRESS", "WAITING_FOR_HITL", "WAITING_FOR_DEPS", "CANCELLING", "DONE", "FAILED", "CANCELLED"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const RUN_STATUSES = ["RUNNING", "WAITING_FOR_HITL", "WAITING_FOR_DEPS", "CANCELLING", "DONE", "FAILED", "CANCELLED"] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];
export const TERMINAL_RUN_STATUSES: readonly RunStatus[] = ["DONE", "FAILED", "CANCELLED"];
export const ACTIVE_RUN_STATUSES: readonly RunStatus[] = ["RUNNING", "WAITING_FOR_HITL", "WAITING_FOR_DEPS", "CANCELLING"];

export const TASK_SIZES = ["S", "M", "L", "XL"] as const;
export type TaskSize = (typeof TASK_SIZES)[number];

/** Maximum number of dependency task ids on one task (FD3). */
export const MAX_TASK_DEPENDS_ON = 32;

export const STAGE_STATUSES = ["RUNNING", "PASS", "NO_OP", "FAILED", "CANCELLED"] as const;
export type StageStatus = (typeof STAGE_STATUSES)[number];

export const STEP_STATUSES = ["PENDING", "READY", "RUNNING", "WAITING_FOR_HITL", "DONE", "NO_OP", "FAILED", "CANCELLED"] as const;
export type StepStatus = (typeof STEP_STATUSES)[number];

export const STEP_TYPES = ["plan", "task", "synthesis"] as const;
export type StepType = (typeof STEP_TYPES)[number];

export const STEP_SOURCES = ["DECLARED", "PLAN", "REPLAN"] as const;
export type StepSource = (typeof STEP_SOURCES)[number];

export const ATTEMPT_STATUSES = ["RUNNING", "DONE", "NO_OP", "NEEDS_HUMAN", "FAILED", "CANCELLED", "LEASE_LOST"] as const;
export type AttemptStatus = (typeof ATTEMPT_STATUSES)[number];

export const OUTCOMES = ["DONE", "NO_OP", "NEEDS_HUMAN", "FAILED", "CANCELLED"] as const;
export type Outcome = (typeof OUTCOMES)[number];

/**
 * Failure causes (protocol §8). `BLOCKED` is the agent's own conclusion that it cannot do the step (NG11): never
 * retried, it fails the run at once. `INVALID_OUTPUT` and `TIMEOUT` are agent faults and count against
 * `step_attempts`; `PROVIDER` and `HARNESS` are infrastructure faults and count against `infra_attempts` (API 3.5),
 * as does a lapsed lease.
 */
export const FAILURE_CAUSES = ["PROVIDER", "INVALID_OUTPUT", "TIMEOUT", "HARNESS", "BLOCKED"] as const;
export type FailureCause = (typeof FAILURE_CAUSES)[number];

/** Which budget a counted failure uses (API 3.5): the agent's (`step_attempts`) or the infrastructure's. */
export type FailureBudget = "agent" | "infra";

export function budgetOf(cause: Exclude<FailureCause, "BLOCKED">): FailureBudget {
  return cause === "PROVIDER" || cause === "HARNESS" ? "infra" : "agent";
}

/** Who released a run whose attempt was running (NG4). Holds also end by `lease` and `hitl` (NG9), with no attempt. */
export const RELEASERS = ["worker", "user"] as const;
export type ReleasedBy = (typeof RELEASERS)[number];

/** Reasons stored on a run. */
export const RUN_REASONS = ["STEP_ATTEMPTS_EXHAUSTED", "INFRA_ATTEMPTS_EXHAUSTED", "STEP_BLOCKED", "CANCELLED_BY_USER", "DEPENDENCY_FAILED"] as const;
export type RunReason = (typeof RUN_REASONS)[number];

/** Reasons a task reports: the run reasons plus the derived ones. */
export type ReasonCode = RunReason | "WAITING_FOR_ANSWER" | "WAITING_FOR_DEPENDENCIES";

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
