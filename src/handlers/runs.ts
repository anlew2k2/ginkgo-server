// Run operations of a user (O3, O10, O11, NG4): start, cancel, release, history and result.
import { DEFAULT_LIMITS } from "../config/defaults.ts";
import { ApiError, invalidState, notFound } from "../domain/errors.ts";
import { runResultOf } from "../domain/inputs.ts";
import type { LimitsInput, ReleaseInput } from "../domain/requests.ts";
import type { RunRecord, SettingsRecord } from "../domain/entities.ts";
import { isActiveRun, isTerminalRun, type RunStatus } from "../domain/vocabulary.ts";
import { listAttemptsOfRun, lockRunningAttemptOfRun } from "../repositories/attempts.ts";
import { inReadSnapshot, type Db } from "../repositories/db.ts";
import { cancelOpenSteps, listStages, listSteps } from "../repositories/graph.ts";
import { workerNames } from "../repositories/identity.ts";
import { closeOpenQuestions, openQuestionsOfRun } from "../repositories/questions.ts";
import { findActiveRunOfTask, findRunOfUser, insertRun, listRunsOfTask, lockRun, setRunStatus } from "../repositories/runs.ts";
import { readRunDerivations } from "../repositories/graphDerivations.ts";
import { readRunRevision } from "../repositories/revision.ts";
import { ensureSettings } from "../repositories/settings.ts";
import { lockTask } from "../repositories/tasks.ts";
import type { HandlerDeps, UserCaller } from "./context.ts";
import { releaseHeldRun } from "./engine/release.ts";
import { openStage, reevaluateDependents, settleRun } from "./engine/runState.ts";
import { classifyDeps } from "./engine/taskDeps.ts";
import { queueNotification } from "./notifications.ts";
import { authorizeRun, authorizeTask } from "./readAccess.ts";
import { ok, transact } from "./transaction.ts";
import { runDetailBody, type RunDetailBody } from "./runViews.ts";
import { runBody, type RunBody } from "./views.ts";
import { lockTasksOfUser } from "../repositories/tasks.ts";

/** The limits a new run pins from the user's shared settings (O11). */
export function limitsOf(settings: SettingsRecord): LimitsInput {
  return {
    step_attempts: settings.step_attempts,
    infra_attempts: settings.infra_attempts,
    max_plan_steps: settings.max_plan_steps,
    max_replans: settings.max_replans,
    step_timeout_minutes: settings.step_timeout_minutes,
  };
}

function startable(latest: RunRecord | undefined): boolean {
  return latest === undefined || latest.status === "FAILED" || latest.status === "CANCELLED";
}

/** Run bodies with their worker names, in the order given. */
async function runBodies(db: Db, runs: readonly RunRecord[]): Promise<RunBody[]> {
  const names = await workerNames(
    db,
    runs.flatMap((run) => (run.worker_id === null ? [] : [run.worker_id])),
  );
  return runs.map((run) => runBody(run, run.worker_id === null ? null : (names.get(run.worker_id) ?? null)));
}

export async function lockedRunBody(db: Db, runId: string): Promise<RunBody> {
  const run = await lockRun(db, runId);
  if (run === null) throw notFound("run");
  const [body] = await runBodies(db, [run]);
  if (body === undefined) throw notFound("run");
  return body;
}

/** POST /tasks/{id}/start: a new run from scratch, pinned to the workflow's current version (O10, WF5). */
export async function startTask(deps: HandlerDeps, user: UserCaller, taskId: string): Promise<RunBody> {
  const task = await authorizeTask(deps, user, taskId);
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
    const limits = limitsOf(settings);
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
  await authorizeTask(deps, user, taskId);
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
  await authorizeTask(deps, user, taskId);
  return { runs: await runBodies(deps.sql, await listRunsOfTask(deps.sql, taskId)) };
}

/** The run and its graph read in one snapshot, so the watermark matches the data returned (protocol §14). */
export async function getRun(deps: HandlerDeps, user: UserCaller, runId: string): Promise<RunDetailBody> {
  await authorizeRun(deps, user, runId);
  return inReadSnapshot(deps.sql, async (tx) => {
    const revision = await readRunRevision(tx, runId);
    const run = await findRunOfUser(tx, runId, user.userId);
    if (run === null) throw notFound("run");
    const names = await workerNames(tx, run.worker_id === null ? [] : [run.worker_id]);
    const stages = await listStages(tx, runId);
    const steps = await listSteps(tx, runId);
    const attempts = await listAttemptsOfRun(tx, runId);
    const openQuestions = await openQuestionsOfRun(tx, runId);
    const derived = await readRunDerivations(tx, runId);
    const workerName = run.worker_id === null ? null : (names.get(run.worker_id) ?? null);
    return runDetailBody(run, workerName, { stages, steps, attempts, openQuestions, revision, derived });
  });
}

export interface RunResultBody {
  run_id: string;
  status: RunStatus;
  result_md: string | null;
}

export async function getRunResult(deps: HandlerDeps, user: UserCaller, runId: string): Promise<RunResultBody> {
  const run = await authorizeRun(deps, user, runId);
  return { run_id: run.run_id, status: run.status, result_md: runResultOf(await listStages(deps.sql, runId)) };
}

/**
 * POST /runs/{id}/release (NG4): the user returns a non-terminal run to the pool, typically when its worker is gone.
 * A running attempt becomes CANCELLED (not counted), so that worker's next heartbeat or complete answers 409
 * LEASE_LOST. A run that no worker holds and that runs nothing is returned unchanged.
 */
export async function releaseRun(deps: HandlerDeps, user: UserCaller, runId: string, input: ReleaseInput): Promise<RunBody> {
  await authorizeRun(deps, user, runId);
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
