// Run operations of a user (O3, O10, O11, NG4): start, cancel, release, history and result.
import { DEFAULT_LIMITS } from "../config/defaults.ts";
import { ApiError, invalidState, notFound } from "../domain/errors.ts";
import type { ReleaseInput } from "../domain/requests.ts";
import type { RunRecord } from "../domain/entities.ts";
import { isActiveRun, isTerminalRun, type RunStatus } from "../domain/vocabulary.ts";
import { listAttemptsOfRun, lockRunningAttemptOfRun } from "../repositories/attempts.ts";
import type { Db } from "../repositories/db.ts";
import { cancelOpenSteps, listStages, listSteps } from "../repositories/graph.ts";
import { workerNames } from "../repositories/identity.ts";
import { closeOpenQuestions, openQuestionsOfRun } from "../repositories/questions.ts";
import { findActiveRunOfTask, findRunOfUser, insertRun, listRunsOfTask, lockRun, setRunStatus } from "../repositories/runs.ts";
import { ensureSettings } from "../repositories/settings.ts";
import { findTask, lockTask } from "../repositories/tasks.ts";
import type { HandlerDeps, UserCaller } from "./context.ts";
import { expireLapsed } from "./engine/expiry.ts";
import { releaseHeldRun } from "./engine/release.ts";
import { openStage, reevaluateDependents, settleRun } from "./engine/runState.ts";
import { classifyDeps } from "./engine/taskDeps.ts";
import { queueNotification } from "./notifications.ts";
import { ok, transact } from "./transaction.ts";
import { runBody, runDetailBody, type RunBody, type RunDetailBody } from "./views.ts";
import { lockTasksOfUser } from "../repositories/tasks.ts";

function startable(latest: RunRecord | undefined): boolean {
  return latest === undefined || latest.status === "FAILED" || latest.status === "CANCELLED";
}

async function ownedTask(db: Db, user: UserCaller, taskId: string): Promise<void> {
  const task = await findTask(db, taskId);
  if (task === null || task.user_id !== user.userId) throw notFound("task");
}

/** Run bodies with their worker names, in the order given. */
async function runBodies(db: Db, runs: readonly RunRecord[]): Promise<RunBody[]> {
  const names = await workerNames(
    db,
    runs.flatMap((run) => (run.worker_id === null ? [] : [run.worker_id])),
  );
  return runs.map((run) => runBody(run, run.worker_id === null ? null : (names.get(run.worker_id) ?? null)));
}

async function lockedRunBody(db: Db, runId: string): Promise<RunBody> {
  const run = await lockRun(db, runId);
  if (run === null) throw notFound("run");
  const [body] = await runBodies(db, [run]);
  if (body === undefined) throw notFound("run");
  return body;
}

/** POST /tasks/{id}/start: a new run from scratch, pinned to the workflow's current version (O10, WF5). */
export async function startTask(deps: HandlerDeps, user: UserCaller, taskId: string): Promise<RunBody> {
  await ownedTask(deps.sql, user, taskId);
  await expireLapsed(deps, { taskId });
  const task = await findTask(deps.sql, taskId);
  if (task === null) throw notFound("task");
  if (!startable((await listRunsOfTask(deps.sql, taskId))[0])) throw invalidState("the task is DONE or has an active run");
  const entry = (await deps.catalog.registry()).find((candidate) => candidate.slug === task.workflow_slug);
  if (entry === undefined) {
    throw new ApiError("WORKFLOWS_UNAVAILABLE", `workflow ${task.workflow_slug} is not in the registry`);
  }
  const version = await deps.catalog.ensureVersion(deps.sql, entry.slug, entry.current);
  return transact(deps, "start", async (tx, effects) => {
    const locked = await lockTask(tx, taskId, user.userId);
    if (locked === null) throw notFound("task");
    if (!startable((await listRunsOfTask(tx, taskId))[0])) throw invalidState("the task is DONE or has an active run");
    // Hold dependency tasks so a concurrent finish cannot race the gate decision (FD4).
    await lockTasksOfUser(tx, user.userId, locked.depends_on);
    const settings = await ensureSettings(tx, user.userId, DEFAULT_LIMITS);
    const gate = await classifyDeps(tx, locked.depends_on);
    const limits = {
      step_attempts: settings.step_attempts,
      max_plan_steps: settings.max_plan_steps,
      max_replans: settings.max_replans,
      step_timeout_minutes: settings.step_timeout_minutes,
    };
    const base = {
      taskId,
      workflowSlug: version.slug,
      workflowVersion: version.version,
      workflowHash: version.hash,
      stageCount: version.index.stages.length,
      limits,
    };
    if (gate === "failed") {
      const run = await insertRun(tx, { ...base, status: "FAILED", reason: "DEPENDENCY_FAILED" });
      await queueNotification(tx, effects, {
        kind: "RUN_FAILED",
        runId: run.run_id,
        taskId,
        detail: "Run failed (DEPENDENCY_FAILED)",
      });
      await reevaluateDependents(tx, taskId, effects);
      return ok(await lockedRunBody(tx, run.run_id));
    }
    if (gate === "waiting") {
      const run = await insertRun(tx, { ...base, status: "WAITING_FOR_DEPS" });
      return ok(await lockedRunBody(tx, run.run_id));
    }
    const run = await insertRun(tx, base);
    await openStage(tx, run.run_id, version.index, 0);
    await settleRun(tx, run.run_id, effects);
    return ok(await lockedRunBody(tx, run.run_id));
  });
}

/** POST /tasks/{id}/cancel (O3): CANCELLING, then CANCELLED once no attempt runs. */
export async function cancelTask(deps: HandlerDeps, user: UserCaller, taskId: string): Promise<RunBody> {
  await ownedTask(deps.sql, user, taskId);
  await expireLapsed(deps, { taskId });
  return transact(deps, "cancel", async (tx, effects) => {
    const active = await findActiveRunOfTask(tx, taskId);
    const run = active === null ? null : await lockRun(tx, active.run_id);
    if (run === null || !isActiveRun(run.status)) throw invalidState("the task has no active run");
    if (run.status === "CANCELLING") return ok(await lockedRunBody(tx, run.run_id));
    await setRunStatus(tx, run.run_id, "CANCELLING", "CANCELLED_BY_USER");
    await cancelOpenSteps(tx, run.run_id, true);
    await closeOpenQuestions(tx, run.run_id);
    await settleRun(tx, run.run_id, effects);
    return ok(await lockedRunBody(tx, run.run_id));
  });
}

export async function listRuns(deps: HandlerDeps, user: UserCaller, taskId: string): Promise<{ runs: RunBody[] }> {
  await ownedTask(deps.sql, user, taskId);
  await expireLapsed(deps, { taskId });
  return { runs: await runBodies(deps.sql, await listRunsOfTask(deps.sql, taskId)) };
}

async function ownedRun(deps: HandlerDeps, user: UserCaller, runId: string): Promise<RunRecord> {
  const before = await findRunOfUser(deps.sql, runId, user.userId);
  if (before === null) throw notFound("run");
  await expireLapsed(deps, { runIds: [runId] });
  const run = await findRunOfUser(deps.sql, runId, user.userId);
  if (run === null) throw notFound("run");
  return run;
}

export async function getRun(deps: HandlerDeps, user: UserCaller, runId: string): Promise<RunDetailBody> {
  const run = await ownedRun(deps, user, runId);
  const [names, stages, steps, attempts, questions] = await Promise.all([
    workerNames(deps.sql, run.worker_id === null ? [] : [run.worker_id]),
    listStages(deps.sql, runId),
    listSteps(deps.sql, runId),
    listAttemptsOfRun(deps.sql, runId),
    openQuestionsOfRun(deps.sql, runId),
  ]);
  const workerName = run.worker_id === null ? null : (names.get(run.worker_id) ?? null);
  return runDetailBody(run, workerName, stages, steps, attempts, questions);
}

export interface RunResultBody {
  run_id: string;
  status: RunStatus;
  result_md: string | null;
}

export async function getRunResult(deps: HandlerDeps, user: UserCaller, runId: string): Promise<RunResultBody> {
  const run = await ownedRun(deps, user, runId);
  // The last closed stage's result; a stage FAILED by a BLOCKED attempt holds that attempt's report (NG11).
  const withResult = (await listStages(deps.sql, runId)).filter(
    (stage) => stage.status === "PASS" || stage.status === "NO_OP" || (stage.status === "FAILED" && stage.result_md !== null),
  );
  return { run_id: run.run_id, status: run.status, result_md: withResult.at(-1)?.result_md ?? null };
}

/**
 * POST /runs/{id}/release (NG4): the user returns a non-terminal run to the pool, typically when its worker is gone.
 * A running attempt becomes CANCELLED (not counted), so that worker's next heartbeat or complete answers 409
 * LEASE_LOST. A run that no worker holds and that runs nothing is returned unchanged.
 */
export async function releaseRun(deps: HandlerDeps, user: UserCaller, runId: string, input: ReleaseInput): Promise<RunBody> {
  await ownedRun(deps, user, runId);
  return transact(deps, "release", async (tx, effects) => {
    const run = await lockRun(tx, runId);
    if (run === null) throw notFound("run");
    if (isTerminalRun(run.status)) throw invalidState("the run has already ended");
    const running = await lockRunningAttemptOfRun(tx, runId);
    if (run.worker_id === null && running === null) return ok(await lockedRunBody(tx, runId));
    await releaseHeldRun(tx, run, running, input.reason === null ? { by: "user" } : { by: "user", reason: input.reason }, effects);
    return ok(await lockedRunBody(tx, runId));
  });
}
