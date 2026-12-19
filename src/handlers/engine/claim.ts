// POST /claims (O2, O8, NG1, NG3, NG8, NG9): one step with its lease. How many attempts a worker runs at once is the
// worker's own setting (`worker.max_agents` in its settings.yaml); the server sets no limit. It first continues a run it holds, else takes the best unheld run and becomes its holder in the same transaction. A run
// runs one step at a time. Every claim renews the worker's hold on the run.
import { LEASE_SECONDS } from "../../config/defaults.ts";
import type { RunRecord, StepRecord } from "../../domain/entities.ts";
import { inputRefsFor, type InputRef } from "../../domain/inputs.ts";
import type { ClaimInput } from "../../domain/requests.ts";
import type { StepSource, StepType } from "../../domain/vocabulary.ts";
import { countRunningAttempts, insertAttempt } from "../../repositories/attempts.ts";
import { lockHeldCandidate, lockUnheldCandidate } from "../../repositories/claims.ts";
import type { Tx } from "../../repositories/db.ts";
import { listStages, listSteps, setStepStatus } from "../../repositories/graph.ts";
import { touchWorker } from "../../repositories/identity.ts";
import { setRunWorker } from "../../repositories/runs.ts";
import { findTask } from "../../repositories/tasks.ts";
import type { HandlerDeps, WorkerCaller } from "../context.ts";
import { ok, transact } from "../transaction.ts";
import { expireLapsed } from "./expiry.ts";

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
  actions: string[];
  content: string | null;
}

export interface ClaimView {
  attempt_id: string;
  lease_expires_at: string;
  run: {
    run_id: string;
    task_id: string;
    workflow_slug: string;
    workflow_version: string;
    workflow_hash: string;
    resumed_from_run_id: string | null;
  };
  step: ClaimStepView;
  limits: { max_plan_steps: number; replans_left: number; step_timeout_minutes: number };
  inputs: InputRef[];
}

const CANDIDATE_TRIES = 5;

/** The READY step to run next: lowest stage, then lowest ordinal (NG3). */
function nextReadyStep(steps: readonly StepRecord[]): StepRecord | undefined {
  return steps.filter((step) => step.status === "READY").toSorted((a, b) => a.stage_index - b.stage_index || a.ordinal - b.ordinal)[0];
}

async function claimStep(tx: Tx, run: RunRecord, steps: readonly StepRecord[], step: StepRecord, worker: WorkerCaller): Promise<ClaimView> {
  const stages = await listStages(tx, run.run_id);
  const stage = stages.find((candidate) => candidate.stage_index === step.stage_index);
  if (stage === undefined) throw new Error(`stage ${step.stage_index} of run ${run.run_id} is missing`);
  const inputs = inputRefsFor({
    step,
    stageSteps: steps.filter((other) => other.stage_index === step.stage_index),
    closedEarlierStages: stages
      .filter((other) => other.stage_index < step.stage_index && (other.status === "PASS" || other.status === "NO_OP"))
      .map((other) => other.stage_id),
    hasUpstream: ((await findTask(tx, run.task_id))?.depends_on.length ?? 0) > 0,
  });
  await setRunWorker(tx, run.run_id, worker.workerId);
  await setStepStatus(tx, run.run_id, [step.step_id], "RUNNING");
  const attempt = await insertAttempt(tx, {
    runId: run.run_id,
    stepId: step.step_id,
    workerId: worker.workerId,
    workerName: worker.name,
    workerVersion: worker.version,
    leaseSeconds: LEASE_SECONDS,
    inputRefs: inputs.map((input) => input.ref),
  });
  return {
    attempt_id: attempt.attempt_id,
    lease_expires_at: attempt.lease_expires_at.toISOString(),
    run: {
      run_id: run.run_id,
      task_id: run.task_id,
      workflow_slug: run.workflow_slug,
      workflow_version: run.workflow_version,
      workflow_hash: run.workflow_hash,
      resumed_from_run_id: run.resumed_from_run_id,
    },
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
      actions: [...step.actions],
      content: step.content,
    },
    limits: {
      max_plan_steps: run.limits.max_plan_steps,
      replans_left: Math.max(0, run.limits.max_replans - run.replans_used),
      step_timeout_minutes: run.limits.step_timeout_minutes,
    },
    inputs,
  };
}

/** A step of the locked run, or null when the run is not RUNNING, already runs a step (NG3) or has no READY step. */
async function claimFromRun(tx: Tx, run: RunRecord, worker: WorkerCaller): Promise<ClaimView | null> {
  if (run.status !== "RUNNING" || (await countRunningAttempts(tx, run.run_id)) > 0) return null;
  const steps = await listSteps(tx, run.run_id);
  const ready = nextReadyStep(steps);
  return ready === undefined ? null : claimStep(tx, run, steps, ready, worker);
}

type Picked = { kind: "claimed"; claim: ClaimView } | { kind: "none" } | { kind: "raced"; runId: string };

async function pick(tx: Tx, worker: WorkerCaller, input: ClaimInput, skipped: readonly string[]): Promise<Picked> {
  // Locks the worker row first: claims of one worker run one after another.
  await touchWorker(tx, worker.workerId);
  const run = (await lockHeldCandidate(tx, worker.workerId, skipped)) ?? (await lockUnheldCandidate(tx, { userId: worker.userId, mode: input.mode }, skipped));
  if (run === null) return { kind: "none" };
  const claim = await claimFromRun(tx, run, worker);
  return claim === null ? { kind: "raced", runId: run.run_id } : { kind: "claimed", claim };
}

/** Claims the next step, or null (204) when nothing is claimable for this worker. */
export async function claimWork(deps: HandlerDeps, worker: WorkerCaller, input: ClaimInput): Promise<ClaimView | null> {
  await expireLapsed(deps, {});
  const skipped: string[] = [];
  for (let attempt = 0; attempt < CANDIDATE_TRIES; attempt += 1) {
    const picked = await transact<Picked>(deps, "claim", async (tx) => ok(await pick(tx, worker, input, skipped)));
    if (picked.kind === "claimed") return picked.claim;
    if (picked.kind === "none") return null;
    skipped.push(picked.runId);
  }
  return null;
}
