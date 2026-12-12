// POST /attempts/{id}/complete (O4, protocol §8): checks in contract order, apply, idempotent replay.
import { checkCompletionShape } from "../../domain/completion.ts";
import type { AttemptRecord, RunRecord, StepRecord } from "../../domain/entities.ts";
import { ApiError } from "../../domain/errors.ts";
import type { CompletionInput } from "../../domain/requests.ts";
import { ATTEMPT_STATUSES, RUN_STATUSES, STEP_STATUSES, type AttemptStatus, type RunStatus, type StepStatus } from "../../domain/vocabulary.ts";
import { asNullableOneOf, asOneOf, asRecord, asString } from "../../lib/decode.ts";
import { canonicalJson, sha256Hex } from "../../lib/hash.ts";
import { closeAttempt, storeCompletionResponse } from "../../repositories/attempts.ts";
import type { Tx } from "../../repositories/db.ts";
import { findStep, setStepStatus } from "../../repositories/graph.ts";
import { insertEvent, insertExclusion, lockRun, setMergeFailures } from "../../repositories/runs.ts";
import { listRunWorkspaces } from "../../repositories/workspaces.ts";
import type { Effects, HandlerDeps, WorkerCaller } from "../context.ts";
import { committedError, ok, transact } from "../transaction.ts";
import { checkLease, leaseLost, lockOwnedAttempt } from "./attemptAccess.ts";
import { applyStepOutcome, checkStepWorkspaces } from "./completeStep.ts";
import { countMergeFailure } from "./failures.ts";
import { failRun, settleRun } from "./runState.ts";

export interface CompletionAck {
  attempt_id: string;
  status: AttemptStatus;
  step_status: StepStatus | null;
  run_status: RunStatus;
  question_number: number | null;
}

function decodeAck(value: unknown): CompletionAck {
  const record = asRecord(value, "attempts.response");
  const question = record["question_number"];
  return {
    attempt_id: asString(record["attempt_id"], "response.attempt_id"),
    status: asOneOf(record["status"], ATTEMPT_STATUSES, "response.status"),
    step_status: asNullableOneOf(record["step_status"], STEP_STATUSES, "response.step_status"),
    run_status: asOneOf(record["run_status"], RUN_STATUSES, "response.run_status"),
    question_number: typeof question === "number" ? question : null,
  };
}

function isActive(run: RunRecord): boolean {
  return run.status === "RUNNING" || run.status === "WAITING_FOR_HITL";
}

async function applyMergeOutcome(tx: Tx, run: RunRecord, attempt: AttemptRecord, body: CompletionInput, effects: Effects): Promise<void> {
  if (!isActive(run)) return;
  if (body.outcome === "DONE") {
    await setMergeFailures(tx, run.run_id, 0);
    return;
  }
  if (body.outcome !== "FAILED") return;
  const cause = body.failure?.cause;
  if (cause === "INTEGRATION_DIVERGED") {
    await failRun(tx, run, "INTEGRATION_DIVERGED", effects);
  } else if (cause === "NO_ACCESS") {
    if (attempt.worker_id !== null) await insertExclusion(tx, run.run_id, attempt.worker_id);
    await insertEvent(tx, run.run_id, "WORKER_EXCLUDED", { worker_id: attempt.worker_id });
  } else {
    await countMergeFailure(tx, run, effects);
  }
}

/** CANCELLING run: record the attempt; DONE/NO_OP keep the step's result, anything else cancels it (protocol §8). */
async function applyWhileCancelling(tx: Tx, run: RunRecord, step: StepRecord, body: CompletionInput): Promise<void> {
  if (step.status !== "RUNNING") return;
  const status = body.outcome === "DONE" || body.outcome === "NO_OP" ? body.outcome : "CANCELLED";
  await setStepStatus(tx, run.run_id, [step.step_id], status);
}

async function apply(tx: Tx, run: RunRecord, attempt: AttemptRecord, step: StepRecord | null, body: CompletionInput, effects: Effects): Promise<number | null> {
  // Only an active run applies workspaces, nodes or delivered branches; their run-state checks run here, before any write.
  const workspaces = step !== null && isActive(run) ? await listRunWorkspaces(tx, run.run_id) : [];
  if (step !== null && isActive(run)) checkStepWorkspaces(run, workspaces, step, body);
  await closeAttempt(tx, attempt.attempt_id, {
    status: body.outcome,
    workflowVersion: body.workflow_version,
    failure: body.failure,
    usage: body.usage,
    resultMd: body.result_md,
  });
  if (step === null) {
    await applyMergeOutcome(tx, run, attempt, body, effects);
    return null;
  }
  if (run.status === "CANCELLING") {
    await applyWhileCancelling(tx, run, step, body);
    return null;
  }
  if (!isActive(run) || step.status !== "RUNNING") return null;
  return applyStepOutcome({ tx, run, attempt, step, workspaces, body, effects });
}

export async function completeAttempt(deps: HandlerDeps, worker: WorkerCaller, attemptId: string, body: CompletionInput): Promise<CompletionAck> {
  const requestHash = sha256Hex(canonicalJson(body));
  return transact(deps, "complete", async (tx, effects) => {
    const locked = await lockOwnedAttempt(tx, worker, attemptId);
    const { run, attempt } = locked;
    if (attempt.status === "LEASE_LOST") return committedError(leaseLost());
    if (attempt.status !== "RUNNING") {
      if (attempt.request_hash === requestHash && attempt.response !== null) return ok(decodeAck(attempt.response));
      throw new ApiError("ATTEMPT_CLOSED", "the attempt is already closed with a different result");
    }
    const lost = await checkLease(tx, locked, effects);
    if (lost !== null) return committedError(lost);
    const step = attempt.step_id === null ? null : await findStep(tx, run.run_id, attempt.step_id);
    checkCompletionShape(body, { kind: attempt.kind, stepType: step?.type ?? null });
    const questionNumber = await apply(tx, run, attempt, step, body, effects);
    await settleRun(tx, run.run_id, effects);
    const after = await lockRun(tx, run.run_id);
    const stepAfter = step === null ? null : await findStep(tx, run.run_id, step.step_id);
    if (after === null) throw new Error(`run ${run.run_id} vanished`);
    const ack: CompletionAck = {
      attempt_id: attempt.attempt_id,
      status: body.outcome,
      step_status: stepAfter?.status ?? null,
      run_status: after.status,
      question_number: questionNumber,
    };
    await storeCompletionResponse(tx, attempt.attempt_id, requestHash, ack);
    return ok(ack);
  });
}
