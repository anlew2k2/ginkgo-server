// The merge loop endpoints of a MERGE attempt (G3, G4, MR5, protocol §7). Each endpoint is keyed by step; the server
// takes the repository from the step, locks that repository's row and compares and sets only that row.
import { MERGE_PENDING_LIMIT } from "../../config/defaults.ts";
import { ApiError, invalidState } from "../../domain/errors.ts";
import type { PendingMergeRecord, RunRecord, RunWorkspaceRecord, StepRecord } from "../../domain/entities.ts";
import type { MergeRefInput, PendingMergeInput } from "../../domain/requests.ts";
import type { Db, Tx } from "../../repositories/db.ts";
import { addDependencyToDependents, findStep, insertSteps, listSteps, pendingMergeSteps, setMergeState } from "../../repositories/graph.ts";
import { insertEvent, reserveOrdinals } from "../../repositories/runs.ts";
import { advanceRepoIntegrationHead, listRunWorkspaces, lockRunWorkspace, setRepoPendingMerge } from "../../repositories/workspaces.ts";
import type { Effects, HandlerDeps, WorkerCaller } from "../context.ts";
import { committedError, ok, transact } from "../transaction.ts";
import { checkLease, lockOwnedAttempt, type LockedAttempt } from "./attemptAccess.ts";
import { settleRun } from "./runState.ts";

export interface PendingStepView {
  step_id: string;
  branch: string;
  head_commit: string;
}

export interface MergeRepositoryView {
  repository: string;
  integration_branch: string;
  integration_head: string;
  pending_merge: PendingMergeRecord | null;
  pending: PendingStepView[];
}

/** One entry per repository of the run, in `position` order, each with at most 20 pending steps (H8). */
export interface MergeStateView {
  repositories: MergeRepositoryView[];
}

export async function mergeStateOf(db: Db, runId: string): Promise<MergeStateView> {
  const workspaces = await listRunWorkspaces(db, runId);
  if (workspaces.length === 0) throw invalidState("the run has no workspaces");
  const pending = await pendingMergeSteps(db, runId, MERGE_PENDING_LIMIT);
  return {
    repositories: workspaces.map((workspace) => ({
      repository: workspace.repository,
      integration_branch: workspace.integration_branch,
      integration_head: workspace.integration_head,
      pending_merge: workspace.pending_merge,
      pending: pending
        .filter((step) => step.repository === workspace.repository)
        .map((step) => ({ step_id: step.step_id, branch: step.branch ?? "", head_commit: step.head_commit ?? "" })),
    })),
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

interface StepInRepository {
  step: StepRecord | null;
  /** The locked row of the step's repository; null when the step is unknown or has none. */
  workspace: RunWorkspaceRecord | null;
}

async function stepInRepository(tx: Db, run: RunRecord, stepId: string): Promise<StepInRepository> {
  const step = await findStep(tx, run.run_id, stepId);
  const repository = step?.repository ?? null;
  const workspace = repository === null ? null : await lockRunWorkspace(tx, run.run_id, repository);
  return { step, workspace };
}

export async function recordPendingMerge(deps: HandlerDeps, worker: WorkerCaller, attemptId: string, input: PendingMergeInput): Promise<MergeStateView> {
  return withMergeAttempt(deps, worker, attemptId, "pending-merge", async (tx, { run }) => {
    const { step, workspace } = await stepInRepository(tx, run, input.step_id);
    if (step === null || step.merge_state !== "PENDING" || workspace === null) throw headMismatch(`step ${input.step_id} is not waiting to merge`);
    if (workspace.integration_head !== input.base) throw headMismatch(`base differs from the integration head of ${workspace.repository}`);
    await setRepoPendingMerge(tx, run.run_id, workspace.repository, { step_id: input.step_id, head: input.head, base: input.base });
    return mergeStateOf(tx, run.run_id);
  });
}

async function markMerged(tx: Tx, run: RunRecord, step: StepRecord, workspace: RunWorkspaceRecord, head: string, effects: Effects): Promise<MergeStateView> {
  await advanceRepoIntegrationHead(tx, run.run_id, workspace.repository, head);
  await setMergeState(tx, run.run_id, step.step_id, "MERGED");
  await settleRun(tx, run.run_id, effects);
  return mergeStateOf(tx, run.run_id);
}

/** Replay of `merged` or `adopt`: the step is MERGED and its repository's integration head is `head`. */
function isReplay({ step, workspace }: StepInRepository, head: string): boolean {
  return step !== null && step.merge_state === "MERGED" && workspace !== null && workspace.integration_head === head;
}

export async function recordMerged(deps: HandlerDeps, worker: WorkerCaller, attemptId: string, input: MergeRefInput): Promise<MergeStateView> {
  return withMergeAttempt(deps, worker, attemptId, "merged", async (tx, { run }, effects) => {
    const found = await stepInRepository(tx, run, input.step_id);
    if (isReplay(found, input.head)) return mergeStateOf(tx, run.run_id);
    const { step, workspace } = found;
    const pending = workspace?.pending_merge ?? null;
    if (
      step === null ||
      workspace === null ||
      step.merge_state !== "PENDING" ||
      pending === null ||
      pending.step_id !== input.step_id ||
      pending.head !== input.head
    ) {
      throw headMismatch("pending_merge of the step's repository does not match");
    }
    return markMerged(tx, run, step, workspace, input.head, effects);
  });
}

export async function adoptMerge(deps: HandlerDeps, worker: WorkerCaller, attemptId: string, input: MergeRefInput): Promise<MergeStateView> {
  return withMergeAttempt(deps, worker, attemptId, "adopt", async (tx, { run }, effects) => {
    const found = await stepInRepository(tx, run, input.step_id);
    if (isReplay(found, input.head)) return mergeStateOf(tx, run.run_id);
    const { step, workspace } = found;
    if (step === null || workspace === null || step.merge_state !== "PENDING") throw invalidState(`step ${input.step_id} is not waiting to merge`);
    return markMerged(tx, run, step, workspace, input.head, effects);
  });
}

export interface ConflictResult {
  resolve_step_id: string;
  merge: MergeStateView;
}

function latestResolve(steps: readonly StepRecord[], stepId: string): StepRecord | undefined {
  return steps.filter((step) => step.resolves_step_id === stepId).toSorted((a, b) => b.ordinal - a.ordinal)[0];
}

export async function recordConflict(deps: HandlerDeps, worker: WorkerCaller, attemptId: string, input: { step_id: string }): Promise<ConflictResult> {
  return withMergeAttempt(deps, worker, attemptId, "conflict", async (tx, { run }, effects) => {
    const { workspace } = await stepInRepository(tx, run, input.step_id);
    const steps = await listSteps(tx, run.run_id);
    const step = steps.find((candidate) => candidate.step_id === input.step_id);
    if (step !== undefined && step.merge_state === "CONFLICT") {
      const existing = latestResolve(steps, step.step_id);
      if (existing !== undefined) return { resolve_step_id: existing.step_id, merge: await mergeStateOf(tx, run.run_id) };
    }
    if (step === undefined || workspace === null || step.merge_state !== "PENDING") throw invalidState(`step ${input.step_id} is not waiting to merge`);
    await setMergeState(tx, run.run_id, step.step_id, "CONFLICT");
    if (workspace.pending_merge?.step_id === step.step_id) await setRepoPendingMerge(tx, run.run_id, workspace.repository, null);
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
        repository: workspace.repository,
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
