// Failure counting (O5) and lazy lease expiry (protocol §5). Callers hold the run lock and the attempt lock.
import type { AttemptRecord, RunRecord, StepRecord } from "../../domain/entities.ts";
import { closeAttempt } from "../../repositories/attempts.ts";
import type { Db } from "../../repositories/db.ts";
import { findStep, incrementFailedAttempts, setStepStatus } from "../../repositories/graph.ts";
import { insertEvent } from "../../repositories/runs.ts";
import type { Effects } from "../context.ts";
import { failRun } from "./runState.ts";

/** A counted unsuccessful attempt: retry while attempts are left, else the step and the run fail. */
export async function countStepFailure(tx: Db, run: RunRecord, step: StepRecord, effects: Effects): Promise<void> {
  const failed = await incrementFailedAttempts(tx, run.run_id, step.step_id);
  if (failed < run.limits.step_attempts) {
    await setStepStatus(tx, run.run_id, [step.step_id], "READY");
    return;
  }
  await setStepStatus(tx, run.run_id, [step.step_id], "FAILED");
  await failRun(tx, run, "STEP_ATTEMPTS_EXHAUSTED", effects);
}

/**
 * Expires an attempt whose lease passed: LEASE_LOST, then the failure rules as for a counted failure. In a
 * CANCELLING run the step is cancelled instead; in a terminal run only the attempt changes. The run stays held by
 * the same worker (NG4): it waits for that worker to claim again, or for a user release.
 */
export async function expireAttempt(tx: Db, run: RunRecord, attempt: AttemptRecord, effects: Effects): Promise<void> {
  await closeAttempt(tx, attempt.attempt_id, { status: "LEASE_LOST", workflowVersion: null, failure: null, usage: null, resultMd: null });
  await insertEvent(tx, run.run_id, "LEASE_LOST", { attempt_id: attempt.attempt_id, step_id: attempt.step_id });
  if (run.status === "DONE" || run.status === "FAILED" || run.status === "CANCELLED") return;
  const step = await findStep(tx, run.run_id, attempt.step_id);
  if (step === null || step.status !== "RUNNING") return;
  if (run.status === "CANCELLING") {
    await setStepStatus(tx, run.run_id, [step.step_id], "CANCELLED");
    return;
  }
  await countStepFailure(tx, run, step, effects);
}
