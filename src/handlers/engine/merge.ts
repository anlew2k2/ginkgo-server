// The merge loop endpoints of a MERGE attempt (G3, G4, protocol §7).
import { MERGE_PENDING_LIMIT } from "../../config/defaults.ts";
import { ApiError, invalidState } from "../../domain/errors.ts";
import type { PendingMergeRecord, RunRecord, StepRecord } from "../../domain/entities.ts";
import type { MergeRefInput, PendingMergeInput } from "../../domain/requests.ts";
import type { Db, Tx } from "../../repositories/db.ts";
import {
  addDependencyToDependents,
  findStep,
  insertSteps,
  listSteps,
  pendingMergeSteps,
  setMergeState,
} from "../../repositories/graph.ts";
import { advanceIntegrationHead, insertEvent, lockRun, reserveOrdinals, setPendingMerge } from "../../repositories/runs.ts";
import type { Effects, HandlerDeps, WorkerCaller } from "../context.ts";
import { committedError, ok, transact } from "../transaction.ts";
import { checkLease, lockOwnedAttempt, type LockedAttempt } from "./attemptAccess.ts";
import { settleRun } from "./runState.ts";

export interface MergeStateView {
  integration_head: string;
  pending_merge: PendingMergeRecord | null;
  pending: Array<{ step_id: string; branch: string; head_commit: string }>;
}

export async function mergeStateOf(db: Db, runId: string): Promise<MergeStateView> {
  const run = await lockRun(db, runId);
  if (run === null || run.integration_head === null) throw invalidState("the run has no integration branch");
  const pending = await pendingMergeSteps(db, runId, MERGE_PENDING_LIMIT);
  return {
    integration_head: run.integration_head,
    pending_merge: run.pending_merge,
    pending: pending.map((step) => ({ step_id: step.step_id, branch: step.branch ?? "", head_commit: step.head_commit ?? "" })),
  };
}

function headMismatch(message: string): ApiError {
  return new ApiError("INTEGRATION_HEAD_MISMATCH", message);
}

type MergeOp<T> = (tx: Tx, locked: LockedAttempt, effects: Effects) => Promise<T>;

/** Ownership, MERGE kind and lease checks, then `op`. */
async function withMergeAttempt<T>(deps: HandlerDeps, worker: WorkerCaller, attemptId: string, cause: string, op: MergeOp<T>): Promise<T> {
  return transact(deps, cause, async (tx, effects) => {
    const locked = await lockOwnedAttempt(tx, worker, attemptId);
    if (locked.attempt.kind !== "MERGE") throw invalidState("only MERGE attempts may call the merge endpoints");
    const lost = await checkLease(tx, locked, effects);
    if (lost !== null) return committedError(lost);
    return ok(await op(tx, locked, effects));
  });
}

async function stepOf(tx: Db, run: RunRecord, stepId: string): Promise<StepRecord | null> {
  return findStep(tx, run.run_id, stepId);
}

export async function recordPendingMerge(
  deps: HandlerDeps,
  worker: WorkerCaller,
  attemptId: string,
  input: PendingMergeInput,
): Promise<MergeStateView> {
  return withMergeAttempt(deps, worker, attemptId, "pending-merge", async (tx, { run }) => {
    const step = await stepOf(tx, run, input.step_id);
    if (step === null || step.merge_state !== "PENDING") throw headMismatch(`step ${input.step_id} is not waiting to merge`);
    if (run.integration_head !== input.base) throw headMismatch("base differs from the integration head");
    await setPendingMerge(tx, run.run_id, { step_id: input.step_id, head: input.head, base: input.base });
    return mergeStateOf(tx, run.run_id);
  });
}

async function markMerged(tx: Tx, run: RunRecord, step: StepRecord, head: string, effects: Effects): Promise<MergeStateView> {
  await advanceIntegrationHead(tx, run.run_id, head);
  await setMergeState(tx, run.run_id, step.step_id, "MERGED");
  await settleRun(tx, run.run_id, effects);
  return mergeStateOf(tx, run.run_id);
}

function isReplay(run: RunRecord, step: StepRecord | null, head: string): boolean {
  return step !== null && step.merge_state === "MERGED" && run.integration_head === head;
}

export async function recordMerged(deps: HandlerDeps, worker: WorkerCaller, attemptId: string, input: MergeRefInput): Promise<MergeStateView> {
  return withMergeAttempt(deps, worker, attemptId, "merged", async (tx, { run }, effects) => {
    const step = await stepOf(tx, run, input.step_id);
    if (isReplay(run, step, input.head)) return mergeStateOf(tx, run.run_id);
    const pending = run.pending_merge;
    if (step === null || step.merge_state !== "PENDING" || pending === null || pending.step_id !== input.step_id || pending.head !== input.head) {
      throw headMismatch("pending_merge does not match");
    }
    return markMerged(tx, run, step, input.head, effects);
  });
}

export async function adoptMerge(deps: HandlerDeps, worker: WorkerCaller, attemptId: string, input: MergeRefInput): Promise<MergeStateView> {
  return withMergeAttempt(deps, worker, attemptId, "adopt", async (tx, { run }, effects) => {
    const step = await stepOf(tx, run, input.step_id);
    if (isReplay(run, step, input.head)) return mergeStateOf(tx, run.run_id);
    if (step === null || step.merge_state !== "PENDING") throw invalidState(`step ${input.step_id} is not waiting to merge`);
    return markMerged(tx, run, step, input.head, effects);
  });
}

export interface ConflictResult {
  resolve_step_id: string;
  merge: MergeStateView;
}

function latestResolve(steps: readonly StepRecord[], stepId: string): StepRecord | undefined {
  return steps.filter((step) => step.resolves_step_id === stepId).sort((a, b) => b.ordinal - a.ordinal)[0];
}

export async function recordConflict(
  deps: HandlerDeps,
  worker: WorkerCaller,
  attemptId: string,
  input: { step_id: string },
): Promise<ConflictResult> {
  return withMergeAttempt(deps, worker, attemptId, "conflict", async (tx, { run }, effects) => {
    const steps = await listSteps(tx, run.run_id);
    const step = steps.find((candidate) => candidate.step_id === input.step_id);
    if (step !== undefined && step.merge_state === "CONFLICT") {
      const existing = latestResolve(steps, step.step_id);
      if (existing !== undefined) return { resolve_step_id: existing.step_id, merge: await mergeStateOf(tx, run.run_id) };
    }
    if (step === undefined || step.merge_state !== "PENDING") throw invalidState(`step ${input.step_id} is not waiting to merge`);
    await setMergeState(tx, run.run_id, step.step_id, "CONFLICT");
    if (run.pending_merge?.step_id === step.step_id) await setPendingMerge(tx, run.run_id, null);
    const n = 1 + steps.filter((candidate) => candidate.resolves_step_id === step.step_id).length;
    const resolveId = `${step.step_id}.resolve-${n}`;
    const ordinal = await reserveOrdinals(tx, run.run_id, 1);
    await insertSteps(tx, run.run_id, [
      {
        step_id: resolveId,
        stage_index: step.stage_index,
        local_id: `${step.local_id}.resolve-${n}`,
        ordinal,
        type: "resolve",
        source: "RESOLVE",
        instruction_step_id: null,
        depends_on: [],
        writes_code: true,
        actions: [],
        content: null,
        resolves_step_id: step.step_id,
      },
    ]);
    await addDependencyToDependents(tx, run.run_id, step.step_id, resolveId);
    await insertEvent(tx, run.run_id, "MERGE_CONFLICT", { step_id: step.step_id, resolve_step_id: resolveId });
    await settleRun(tx, run.run_id, effects);
    return { resolve_step_id: resolveId, merge: await mergeStateOf(tx, run.run_id) };
  });
}
