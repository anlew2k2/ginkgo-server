// Failure counting (O5) and lazy lease expiry (protocol §5). Callers hold the run lock and the attempt lock.
import type { AttemptRecord, RunRecord, StepRecord } from "../../domain/entities.ts";
import { closeAttempt } from "../../repositories/attempts.ts";
import type { Db } from "../../repositories/db.ts";
import type { FailureBudget } from "../../domain/vocabulary.ts";
import { findStep, incrementFailedAttempts, incrementInfraFailures, setStepStatus } from "../../repositories/graph.ts";
import { insertEvent } from "../../repositories/runs.ts";
import type { Effects } from "../context.ts";
import { failRun } from "./runState.ts";

/**
 * A counted unsuccessful attempt: retry while the budget it belongs to has attempts left, else the step and the run
 * fail. Agent faults use `step_attempts`; infrastructure faults use `infra_attempts` (API 3.5), so a lapsed lease or a
 * provider outage does not use up the attempts an agent gets to produce a valid result.
 */
export async function countStepFailure(tx: Db, run: RunRecord, step: StepRecord, budget: FailureBudget, effects: Effects): Promise<void> {
  const infra = budget === "infra";
  const failed = infra ? await incrementInfraFailures(tx, run.run_id, step.step_id) : await incrementFailedAttempts(tx, run.run_id, step.step_id);
  const limit = infra ? run.limits.infra_attempts : run.limits.step_attempts;
  if (failed < limit) {
    await setStepStatus(tx, run.run_id, [step.step_id], "READY");
    return;
  }
  await setStepStatus(tx, run.run_id, [step.step_id], "FAILED");
  await failRun(tx, run, infra ? "INFRA_ATTEMPTS_EXHAUSTED" : "STEP_ATTEMPTS_EXHAUSTED", effects);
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
  await countStepFailure(tx, run, step, "infra", effects);
}
