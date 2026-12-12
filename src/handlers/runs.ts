// Run operations of a user (O3, O10, O11): start, cancel, history and result.
import { DEFAULT_LIMITS } from "../config/defaults.ts";
import { ApiError, invalidState, notFound } from "../domain/errors.ts";
import type { BranchRecord, RunRecord, RunWorkspaceRecord } from "../domain/entities.ts";
import { isActiveRun, type RunStatus } from "../domain/vocabulary.ts";
import { listAttemptsOfRun } from "../repositories/attempts.ts";
import type { Db } from "../repositories/db.ts";
import { abandonPendingMerges, cancelOpenSteps, listStages, listSteps } from "../repositories/graph.ts";
import { closeOpenQuestions, openQuestionsOfRun } from "../repositories/questions.ts";
import { findActiveRunOfTask, findRunOfUser, insertRun, listRunsOfTask, lockRun, setRunStatus } from "../repositories/runs.ts";
import { ensureSettings } from "../repositories/settings.ts";
import { listRunWorkspaces, listWorkspacesOfRuns } from "../repositories/workspaces.ts";
import { findTask, lockTask } from "../repositories/tasks.ts";
import type { HandlerDeps, UserCaller } from "./context.ts";
import { expireLapsed } from "./engine/expiry.ts";
import { openStage, settleRun } from "./engine/runState.ts";
import { ok, transact } from "./transaction.ts";
import { runBody, runDetailBody, type RunBody, type RunDetailBody } from "./views.ts";

function startable(latest: RunRecord | undefined): boolean {
  return latest === undefined || latest.status === "FAILED" || latest.status === "CANCELLED";
}

async function ownedTask(db: Db, user: UserCaller, taskId: string): Promise<void> {
  const task = await findTask(db, taskId);
  if (task === null || task.user_id !== user.userId) throw notFound("task");
}

async function lockedRunBody(db: Db, runId: string): Promise<RunBody> {
  const run = await lockRun(db, runId);
  if (run === null) throw notFound("run");
  return runBody(run, await listRunWorkspaces(db, runId));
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
    const settings = await ensureSettings(tx, user.userId, DEFAULT_LIMITS);
    const run = await insertRun(tx, {
      taskId,
      workflowSlug: version.slug,
      workflowVersion: version.version,
      workflowHash: version.hash,
      stageCount: version.index.stages.length,
      limits: {
        step_attempts: settings.step_attempts,
        max_plan_steps: settings.max_plan_steps,
        max_replans: settings.max_replans,
        step_timeout_minutes: settings.step_timeout_minutes,
      },
    });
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
    await abandonPendingMerges(tx, run.run_id);
    await settleRun(tx, run.run_id, effects);
    return ok(await lockedRunBody(tx, run.run_id));
  });
}

export async function listRuns(deps: HandlerDeps, user: UserCaller, taskId: string): Promise<{ runs: RunBody[] }> {
  await ownedTask(deps.sql, user, taskId);
  await expireLapsed(deps, { taskId });
  const runs = await listRunsOfTask(deps.sql, taskId);
  const workspaces = await listWorkspacesOfRuns(
    deps.sql,
    runs.map((run) => run.run_id),
  );
  return { runs: runs.map((run) => runBody(run, workspaces.get(run.run_id) ?? [])) };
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
  const [workspaces, stages, steps, attempts, questions] = await Promise.all([
    listRunWorkspaces(deps.sql, runId),
    listStages(deps.sql, runId),
    listSteps(deps.sql, runId),
    listAttemptsOfRun(deps.sql, runId),
    openQuestionsOfRun(deps.sql, runId),
  ]);
  return runDetailBody(run, workspaces, stages, steps, attempts, questions);
}

export interface RunResultBody {
  run_id: string;
  status: RunStatus;
  result_md: string | null;
  branches: BranchRecord[];
}

/** MR7: one delivered branch per repository with a delivered commit, in `position` order. */
function deliveredBranches(workspaces: readonly RunWorkspaceRecord[]): BranchRecord[] {
  return workspaces.flatMap((workspace) =>
    workspace.delivered_commit === null ? [] : [{ repository: workspace.repository, branch: workspace.integration_branch, commit: workspace.delivered_commit }],
  );
}

export async function getRunResult(deps: HandlerDeps, user: UserCaller, runId: string): Promise<RunResultBody> {
  const run = await ownedRun(deps, user, runId);
  const closed = (await listStages(deps.sql, runId)).filter((stage) => stage.status === "PASS" || stage.status === "NO_OP");
  const branches = deliveredBranches(await listRunWorkspaces(deps.sql, runId));
  return { run_id: run.run_id, status: run.status, result_md: closed.at(-1)?.result_md ?? null, branches };
}
