// Releasing a run back to the pool (NG4, protocol §7): the running attempt, if any, becomes CANCELLED (not counted),
// its step goes back to READY, and the run has no worker any more. Callers hold the run lock.
import type { AttemptRecord, RunRecord } from "../../domain/entities.ts";
import type { WorkerReleaseInput } from "../../domain/requests.ts";
import { ApiError } from "../../domain/errors.ts";
import { isTerminalRun } from "../../domain/vocabulary.ts";
import { canonicalJson, sha256Hex } from "../../lib/hash.ts";
import { closeAttempt, markReleased, storeCompletionResponse } from "../../repositories/attempts.ts";
import type { Tx } from "../../repositories/db.ts";
import { findStep, setStepStatus } from "../../repositories/graph.ts";
import { insertEvent, lockRun, setRunWorker } from "../../repositories/runs.ts";
import type { Effects, HandlerDeps, WorkerCaller } from "../context.ts";
import { committedError, ok, transact } from "../transaction.ts";
import { checkLease, leaseLost, lockOwnedAttempt } from "./attemptAccess.ts";
import { decodeAck, type CompletionAck } from "./complete.ts";
import { settleRun } from "./runState.ts";

/** Who released the run, as recorded in the RUN_RELEASED event. */
export type Release = { by: "worker"; worker_name: string; reason: string } | { by: "user"; reason?: string };

/**
 * Cancels `running` (the run's RUNNING attempt, or null) without counting it, puts its step back to READY (CANCELLED in
 * a CANCELLING run), clears the run's worker and records RUN_RELEASED, then settles the run. A terminal run only gets
 * the attempt closed.
 */
export async function releaseHeldRun(
  tx: Tx,
  run: RunRecord,
  running: AttemptRecord | null,
  release: Release,
  effects: Effects,
  keepHold = false,
): Promise<void> {
  if (running !== null) {
    await closeAttempt(tx, running.attempt_id, { status: "CANCELLED", workflowVersion: null, failure: null, usage: null, resultMd: null });
    // The next attempt of the step reads who released it and why in attempts.md (protocol §10).
    await markReleased(tx, running.attempt_id, release.by, release.reason ?? null);
    const step = await findStep(tx, run.run_id, running.step_id);
    if (step !== null && step.status === "RUNNING" && !isTerminalRun(run.status)) {
      await setStepStatus(tx, run.run_id, [step.step_id], run.status === "CANCELLING" ? "CANCELLED" : "READY");
    }
  }
  if (isTerminalRun(run.status)) return;
  if (keepHold) {
    // R-6 (API 3.5): the worker keeps the run until its current hold lapses, so the run folder it filled stays in use;
    // no other worker can claim the run meanwhile, and the lapsed hold returns it to the pool (RUN_RELEASED by lease).
    await settleRun(tx, run.run_id, effects);
    return;
  }
  await setRunWorker(tx, run.run_id, null);
  await insertEvent(tx, run.run_id, "RUN_RELEASED", { ...release });
  await settleRun(tx, run.run_id, effects);
}

/**
 * POST /attempts/{id}/release: the worker gives its run back because it cannot do the work. Checks follow `complete`
 * (404, 409 LEASE_LOST, replay or 409 ATTEMPT_CLOSED, lapsed lease); the response is stored, so resending the same
 * body returns it again.
 */
export async function releaseAttempt(deps: HandlerDeps, worker: WorkerCaller, attemptId: string, input: WorkerReleaseInput): Promise<CompletionAck> {
  const { reason, keep_hold: keepHold } = input;
  // A 3.4 body (no keep_hold) keeps its 3.4 hash, so its replay still matches.
  const requestHash = sha256Hex(canonicalJson({ release: keepHold ? { reason, keep_hold: true } : { reason } }));
  return transact(deps, "release", async (tx, effects) => {
    const locked = await lockOwnedAttempt(tx, worker, attemptId);
    const { run, attempt } = locked;
    if (attempt.status === "LEASE_LOST" || (attempt.status !== "RUNNING" && attempt.response === null)) return committedError(leaseLost());
    if (attempt.status !== "RUNNING") {
      if (attempt.request_hash === requestHash && attempt.response !== null) return ok(decodeAck(attempt.response));
      throw new ApiError("ATTEMPT_CLOSED", "the attempt is already closed with a different result");
    }
    const lost = await checkLease(tx, locked, effects);
    if (lost !== null) return committedError(lost);
    await releaseHeldRun(tx, run, attempt, { by: "worker", worker_name: worker.name, reason }, effects, keepHold);
    const after = await lockRun(tx, run.run_id);
    const step = await findStep(tx, run.run_id, attempt.step_id);
    if (after === null || step === null) throw new Error(`run ${run.run_id} vanished`);
    const ack: CompletionAck = {
      attempt_id: attempt.attempt_id,
      status: "CANCELLED",
      step_status: step.status,
      run_status: after.status,
      question_number: null,
    };
    await storeCompletionResponse(tx, attempt.attempt_id, requestHash, ack);
    return ok(ack);
  });
}
