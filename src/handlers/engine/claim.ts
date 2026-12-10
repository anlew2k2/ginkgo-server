// POST /claims (O2, O8, G2): one unit of STEP or MERGE work with its lease.
import { LEASE_SECONDS } from "../../config/defaults.ts";
import type { IntentRecord, RunRecord, StepRecord } from "../../domain/entities.ts";
import { inputRefsFor, type InputRef } from "../../domain/inputs.ts";
import type { ClaimInput } from "../../domain/requests.ts";
import type { StepSource, StepType } from "../../domain/vocabulary.ts";
import { hasRunningMerge, insertAttempt } from "../../repositories/attempts.ts";
import { lockClaimCandidate } from "../../repositories/claims.ts";
import type { Tx } from "../../repositories/db.ts";
import { listStages, listSteps, setStartCommit, setStepStatus } from "../../repositories/graph.ts";
import { touchWorker } from "../../repositories/identity.ts";
import type { HandlerDeps, WorkerCaller } from "../context.ts";
import { ok, transact } from "../transaction.ts";
import { type RunWorkspaceView, workspaceView } from "../views.ts";
import { expireLapsed } from "./expiry.ts";
import { mergeStateOf, type MergeStateView } from "./merge.ts";

export interface ClaimStepView {
  step_id: string;
  stage_id: string;
  stage_index: number;
  stage_count: number;
  local_id: string;
  type: StepType;
  source: StepSource;
  instruction_step_id: string | null;
  depends_on: string[];
  writes_code: boolean;
  actions: string[];
  content: string | null;
  start_commit: string | null;
  resolves: { step_id: string; branch: string; head_commit: string } | null;
}

export interface ClaimView {
  attempt_id: string;
  kind: "STEP" | "MERGE";
  lease_expires_at: string;
  run: {
    run_id: string;
    task_id: string;
    workflow_slug: string;
    workflow_version: string;
    workflow_hash: string;
    workspace: RunWorkspaceView | null;
    intent: IntentRecord | null;
  };
  step: ClaimStepView | null;
  limits: { max_plan_steps: number; replans_left: number; step_timeout_minutes: number };
  inputs: InputRef[];
  merge: MergeStateView | null;
}

const CANDIDATE_TRIES = 5;

function claimBase(run: RunRecord): Pick<ClaimView, "run" | "limits"> {
  return {
    run: {
      run_id: run.run_id,
      task_id: run.task_id,
      workflow_slug: run.workflow_slug,
      workflow_version: run.workflow_version,
      workflow_hash: run.workflow_hash,
      workspace: workspaceView(run),
      intent: run.workspace === null ? run.intent : null,
    },
    limits: {
      max_plan_steps: run.limits.max_plan_steps,
      replans_left: Math.max(0, run.limits.max_replans - run.replans_used),
      step_timeout_minutes: run.limits.step_timeout_minutes,
    },
  };
}

async function claimMerge(tx: Tx, run: RunRecord, worker: WorkerCaller): Promise<ClaimView> {
  const attempt = await insertAttempt(tx, {
    runId: run.run_id,
    kind: "MERGE",
    stepId: null,
    workerId: worker.workerId,
    workerName: worker.name,
    workerVersion: worker.version,
    leaseSeconds: LEASE_SECONDS,
    inputRefs: [],
  });
  return {
    attempt_id: attempt.attempt_id,
    kind: "MERGE",
    lease_expires_at: attempt.lease_expires_at.toISOString(),
    ...claimBase(run),
    step: null,
    inputs: [],
    merge: await mergeStateOf(tx, run.run_id),
  };
}

async function claimStep(tx: Tx, run: RunRecord, steps: readonly StepRecord[], step: StepRecord, worker: WorkerCaller): Promise<ClaimView> {
  let startCommit = step.start_commit;
  if (step.writes_code && startCommit === null && run.integration_head !== null) {
    startCommit = run.integration_head;
    await setStartCommit(tx, run.run_id, step.step_id, startCommit);
  }
  const stages = await listStages(tx, run.run_id);
  const stage = stages.find((candidate) => candidate.stage_index === step.stage_index);
  if (stage === undefined) throw new Error(`stage ${step.stage_index} of run ${run.run_id} is missing`);
  const inputs = inputRefsFor({
    step,
    stageSteps: steps.filter((other) => other.stage_index === step.stage_index),
    closedEarlierStages: stages
      .filter((other) => other.stage_index < step.stage_index && (other.status === "PASS" || other.status === "NO_OP"))
      .map((other) => other.stage_id),
  });
  await setStepStatus(tx, run.run_id, [step.step_id], "RUNNING");
  const attempt = await insertAttempt(tx, {
    runId: run.run_id,
    kind: "STEP",
    stepId: step.step_id,
    workerId: worker.workerId,
    workerName: worker.name,
    workerVersion: worker.version,
    leaseSeconds: LEASE_SECONDS,
    inputRefs: inputs.map((input) => input.ref),
  });
  const conflicted = step.resolves_step_id === null ? undefined : steps.find((other) => other.step_id === step.resolves_step_id);
  return {
    attempt_id: attempt.attempt_id,
    kind: "STEP",
    lease_expires_at: attempt.lease_expires_at.toISOString(),
    ...claimBase(run),
    step: {
      step_id: step.step_id,
      stage_id: stage.stage_id,
      stage_index: step.stage_index,
      stage_count: run.stage_count,
      local_id: step.local_id,
      type: step.type,
      source: step.source,
      instruction_step_id: step.instruction_step_id,
      depends_on: [...step.depends_on],
      writes_code: step.writes_code,
      actions: [...step.actions],
      content: step.content,
      start_commit: startCommit,
      resolves:
        conflicted === undefined
          ? null
          : { step_id: conflicted.step_id, branch: conflicted.branch ?? "", head_commit: conflicted.head_commit ?? "" },
    },
    inputs,
    merge: null,
  };
}

type Pick1 = { kind: "claimed"; claim: ClaimView } | { kind: "none" } | { kind: "raced"; runId: string };

async function claimFromRun(tx: Tx, run: RunRecord, worker: WorkerCaller): Promise<ClaimView | null> {
  const steps = await listSteps(tx, run.run_id);
  if (steps.some((step) => step.merge_state === "PENDING") && !(await hasRunningMerge(tx, run.run_id))) {
    return claimMerge(tx, run, worker);
  }
  const ready = steps
    .filter((step) => step.status === "READY")
    .sort((a, b) => a.stage_index - b.stage_index || a.ordinal - b.ordinal)[0];
  return ready === undefined ? null : claimStep(tx, run, steps, ready, worker);
}

/** Claims the next unit of work, or null (204) when nothing is claimable for this worker. */
export async function claimWork(deps: HandlerDeps, worker: WorkerCaller, input: ClaimInput): Promise<ClaimView | null> {
  await expireLapsed(deps, {});
  const skipped: string[] = [];
  for (let attempt = 0; attempt < CANDIDATE_TRIES; attempt += 1) {
    const picked = await transact<Pick1>(deps, "claim", async (tx) => {
      await touchWorker(tx, worker.workerId);
      const run = await lockClaimCandidate(tx, { workerId: worker.workerId, userId: worker.userId, mode: input.mode }, skipped);
      if (run === null) return ok({ kind: "none" });
      const claim = await claimFromRun(tx, run, worker);
      return ok(claim === null ? { kind: "raced", runId: run.run_id } : { kind: "claimed", claim });
    });
    if (picked.kind === "claimed") return picked.claim;
    if (picked.kind === "none") return null;
    skipped.push(picked.runId);
  }
  return null;
}
