// Run-level state transitions shared by every mutation (protocol §3, §6, §9). Callers hold the run lock.
import type { RunRecord } from "../../domain/entities.ts";
import { readySteps } from "../../domain/readiness.ts";
import type { RunReason } from "../../domain/vocabulary.ts";
import { findStage, type WorkflowIndex } from "../../domain/workflow.ts";
import { countRunningAttempts } from "../../repositories/attempts.ts";
import type { Db } from "../../repositories/db.ts";
import { cancelOpenSteps, countStages, insertStage, insertSteps, listSteps, setStepStatus, stopRunningStage } from "../../repositories/graph.ts";
import { closeOpenQuestions, openQuestionsOfRun } from "../../repositories/questions.ts";
import { workerNames } from "../../repositories/identity.ts";
import { insertEvent, findActiveRunOfTask, lockRun, reserveOrdinals, setRunStatus, setRunWorker } from "../../repositories/runs.ts";
import { listTasksDependingOn, lockTask, lockTasksOfUser } from "../../repositories/tasks.ts";
import { findWorkflowVersion } from "../../repositories/workflowVersions.ts";
import type { Effects } from "../context.ts";
import { queueNotification } from "../notifications.ts";
import { classifyDeps } from "./taskDeps.ts";

export async function workflowIndexOf(db: Db, run: RunRecord): Promise<WorkflowIndex> {
  const version = await findWorkflowVersion(db, run.workflow_slug, run.workflow_version);
  if (version === null) throw new Error(`workflow ${run.workflow_slug}/${run.workflow_version} of run ${run.run_id} is not cached`);
  return version.index;
}

/** Opens a stage: the stage row RUNNING and its declared steps PENDING (readiness runs at settle). */
export async function openStage(tx: Db, runId: string, index: WorkflowIndex, stageIndex: number): Promise<void> {
  const stage = findStage(index, stageIndex);
  await insertStage(tx, runId, stageIndex, stage.id);
  const first = await reserveOrdinals(tx, runId, stage.steps.length);
  await insertSteps(
    tx,
    runId,
    stage.steps.map((step, offset) => ({
      step_id: `${stage.id}.${step.id}`,
      stage_index: stageIndex,
      local_id: step.id,
      ordinal: first + offset,
      type: step.type,
      source: "DECLARED",
      instruction_step_id: step.id,
      depends_on: step.depends_on.map((dependency) => `${stage.id}.${dependency}`),
      actions: step.actions,
      content: null,
    })),
  );
}

/**
 * Fails the run: unfinished steps CANCELLED, RUNNING stage FAILED (with `stageResultMd` as its result, the report of
 * a BLOCKED attempt), questions closed.
 */
export async function failRun(tx: Db, run: RunRecord, reason: RunReason, effects: Effects, stageResultMd: string | null = null): Promise<void> {
  await setRunStatus(tx, run.run_id, "FAILED", reason);
  await cancelOpenSteps(tx, run.run_id, false);
  await stopRunningStage(tx, run.run_id, "FAILED", stageResultMd);
  await closeOpenQuestions(tx, run.run_id);
  await queueNotification(tx, effects, { kind: "RUN_FAILED", runId: run.run_id, taskId: run.task_id, detail: `Run failed (${reason})` });
  await reevaluateDependents(tx, run.task_id, effects);
}

/**
 * Finishes the run DONE. `finishedEarlyAtStage` names the stage whose synthesis ended the run before its last stage
 * (`finish_run`, protocol §6); the RUN_DONE event records it.
 */
export async function finishRunDone(tx: Db, run: RunRecord, effects: Effects, finishedEarlyAtStage: string | null = null): Promise<void> {
  await setRunStatus(tx, run.run_id, "DONE");
  await closeOpenQuestions(tx, run.run_id);
  const early = finishedEarlyAtStage !== null;
  await queueNotification(tx, effects, {
    kind: "RUN_DONE",
    runId: run.run_id,
    taskId: run.task_id,
    detail: early ? `Run done (finished early at stage ${finishedEarlyAtStage})` : "Run done",
    payload: early ? { finished_early_at_stage: finishedEarlyAtStage } : {},
  });
  await reevaluateDependents(tx, run.task_id, effects);
}

async function finishCancel(tx: Db, run: RunRecord, effects: Effects): Promise<void> {
  if ((await countRunningAttempts(tx, run.run_id)) > 0) return;
  await setRunStatus(tx, run.run_id, "CANCELLED");
  await cancelOpenSteps(tx, run.run_id, false);
  await stopRunningStage(tx, run.run_id, "CANCELLED");
  await queueNotification(tx, effects, { kind: "RUN_CANCELLED", runId: run.run_id, taskId: run.task_id, detail: "Run cancelled" });
  await reevaluateDependents(tx, run.task_id, effects);
}

/** After a task finishes, promote or fail runs that were WAITING_FOR_DEPS on it (FD4). */
export async function reevaluateDependents(tx: Db, finishedTaskId: string, effects: Effects): Promise<void> {
  const dependents = await listTasksDependingOn(tx, finishedTaskId);
  // Lock dependents in id order so concurrent promotions (diamond deps) and startTask serialise safely.
  const ordered = dependents.toSorted((a, b) => (a.task_id < b.task_id ? -1 : a.task_id > b.task_id ? 1 : 0));
  for (const listed of ordered) {
    const task = await lockTask(tx, listed.task_id, listed.user_id);
    if (task === null) continue;
    await lockTasksOfUser(tx, task.user_id, task.depends_on);
    const active = await findActiveRunOfTask(tx, task.task_id);
    if (active === null || active.status !== "WAITING_FOR_DEPS") continue;
    const locked = await lockRun(tx, active.run_id);
    if (locked === null || locked.status !== "WAITING_FOR_DEPS") continue;
    const gate = await classifyDeps(tx, task.depends_on);
    if (gate === "ready") {
      const version = await findWorkflowVersion(tx, locked.workflow_slug, locked.workflow_version);
      if (version === null) throw new Error(`workflow ${locked.workflow_slug}/${locked.workflow_version} of run ${locked.run_id} is not cached`);
      await setRunStatus(tx, locked.run_id, "RUNNING", null);
      // A resumed run (API 3.5) already carries the stages before its resume point.
      await openStage(tx, locked.run_id, version.index, await countStages(tx, locked.run_id));
      await settleRun(tx, locked.run_id, effects);
    } else if (gate === "failed") {
      await failRun(tx, locked, "DEPENDENCY_FAILED", effects);
    }
  }
}

/** Moves PENDING steps of the RUNNING stage to READY when their dependencies are satisfied. */
export async function applyReadiness(tx: Db, runId: string): Promise<void> {
  const steps = await listSteps(tx, runId);
  const pending = steps.filter((step) => step.status === "PENDING");
  if (pending.length === 0) return;
  const runningStage = Math.max(...steps.map((step) => step.stage_index));
  await setStepStatus(tx, runId, readySteps(steps, runningStage), "READY");
}

/**
 * Ends the hold of a run without a running attempt (NG9): the run goes back to the pool and RUN_RELEASED records why
 * (`lease`: the hold expired; `hitl`: the run waits for an answer).
 */
export async function dropHolder(tx: Db, run: RunRecord, by: "lease" | "hitl"): Promise<void> {
  if (run.worker_id === null) return;
  const names = await workerNames(tx, [run.worker_id]);
  await setRunWorker(tx, run.run_id, null);
  await insertEvent(tx, run.run_id, "RUN_RELEASED", { by, worker_name: names.get(run.worker_id) ?? "" });
}

/**
 * Run status refresh (protocol §3): WAITING_FOR_HITL when nothing can move and a question is open. A waiting run
 * loses its holder at once (NG9), so any free worker may continue it after the answer.
 */
async function refreshStatus(tx: Db, run: RunRecord): Promise<void> {
  const steps = await listSteps(tx, run.run_id);
  const busy = steps.some((step) => step.status === "READY" || step.status === "RUNNING");
  const waiting = !busy && (await openQuestionsOfRun(tx, run.run_id)).length > 0;
  const next = waiting ? "WAITING_FOR_HITL" : "RUNNING";
  if (next !== run.status) await setRunStatus(tx, run.run_id, next);
  if (next === "WAITING_FOR_HITL") await dropHolder(tx, run, "hitl");
}

/**
 * After every change: readiness and status refresh for an active run, or CANCELLING → CANCELLED once no attempt
 * runs. Re-reads the run row (still locked by this transaction).
 */
export async function settleRun(tx: Db, runId: string, effects: Effects): Promise<void> {
  const run = await lockRun(tx, runId);
  if (run === null) throw new Error(`run ${runId} vanished`);
  if (run.status === "CANCELLING") {
    await finishCancel(tx, run, effects);
    return;
  }
  if (run.status !== "RUNNING" && run.status !== "WAITING_FOR_HITL") return;
  await applyReadiness(tx, runId);
  await refreshStatus(tx, run);
}
