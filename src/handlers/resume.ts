// Resuming a FAILED or CANCELLED run (API 3.5, R-8): a new run of the same task, pinned to the same workflow version
// and hash, that carries the results of the stages before the resume point and opens the resume point fresh.
import { DEFAULT_LIMITS } from "../config/defaults.ts";
import type { RunRecord, StageRecord, TaskRecord } from "../domain/entities.ts";
import { invalidRequest, invalidState, notFound } from "../domain/errors.ts";
import type { ResumeInput } from "../domain/requests.ts";
import type { WorkflowIndex } from "../domain/workflow.ts";
import type { Db } from "../repositories/db.ts";
import { carryStages, listStages } from "../repositories/graph.ts";
import { insertRun, listRunsOfTask } from "../repositories/runs.ts";
import { ensureSettings } from "../repositories/settings.ts";
import { lockTask, lockTasksOfUser } from "../repositories/tasks.ts";
import { findWorkflowVersion } from "../repositories/workflowVersions.ts";
import type { HandlerDeps, UserCaller } from "./context.ts";
import { openStage, reevaluateDependents, settleRun } from "./engine/runState.ts";
import { classifyDeps } from "./engine/taskDeps.ts";
import { queueNotification } from "./notifications.ts";
import { authorizeRun } from "./readAccess.ts";
import { limitsOf, lockedRunBody } from "./runs.ts";
import { ok, transact } from "./transaction.ts";
import type { RunBody } from "./views.ts";

const CLOSED = new Set(["PASS", "NO_OP"]);

/** Index of the first stage of `source` that did not close PASS or NO_OP (stage_count when every stage closed). */
export function firstUnclosedStage(stages: readonly StageRecord[], stageCount: number): number {
  for (let index = 0; index < stageCount; index += 1) {
    const stage = stages.find((candidate) => candidate.stage_index === index);
    if (stage === undefined || !CLOSED.has(stage.status)) return index;
  }
  return stageCount;
}

/** The stage index to resume at: `from_stage` when given (never after the first unclosed stage), else that stage. */
export function resumePoint(index: WorkflowIndex, firstUnclosed: number, fromStage: string | null): number {
  if (fromStage === null) return firstUnclosed;
  const at = index.stages.findIndex((stage) => stage.id === fromStage);
  if (at < 0) throw invalidRequest(`the workflow version has no stage ${fromStage}`);
  if (at > firstUnclosed) throw invalidRequest(`stage ${fromStage} comes after a stage that did not close; resume at or before it`);
  return at;
}

/** Checks of protocol §15 that need the locked task: newest run, terminal, task unchanged, version still cached. */
async function checkResumable(tx: Db, task: TaskRecord, source: RunRecord): Promise<WorkflowIndex> {
  const newest = (await listRunsOfTask(tx, task.task_id))[0];
  if (newest?.run_id !== source.run_id) throw invalidState("only the task's newest run can be resumed");
  if (source.status !== "FAILED" && source.status !== "CANCELLED") throw invalidState("only a FAILED or CANCELLED run can be resumed");
  // Stage results and approvals were produced for the task as it was when the run started.
  if (task.content_updated_at.getTime() > source.started_at.getTime()) {
    throw invalidState("the task's content, workflow or dependencies changed after this run started; start a new run instead");
  }
  const version = await findWorkflowVersion(tx, source.workflow_slug, source.workflow_version);
  if (version === null || version.hash !== source.workflow_hash) {
    throw invalidState(`workflow ${source.workflow_slug}/${source.workflow_version} is not available with the run's hash; start a new run instead`);
  }
  return version.index;
}

/** POST /runs/{id}/resume (MCP `resume_run`). */
export async function resumeRun(deps: HandlerDeps, user: UserCaller, runId: string, input: ResumeInput): Promise<RunBody> {
  const authorized = await authorizeRun(deps, user, runId);
  return transact(deps, "resume", async (tx, effects) => {
    // Task first, as start does: it serializes this resume with a concurrent start, update or resume of the task.
    const task = await lockTask(tx, authorized.task_id, user.userId);
    if (task === null) throw notFound("run");
    const source = (await listRunsOfTask(tx, task.task_id)).find((run) => run.run_id === runId);
    if (source === undefined) throw notFound("run");
    const index = await checkResumable(tx, task, source);
    const at = resumePoint(index, firstUnclosedStage(await listStages(tx, source.run_id), source.stage_count), input.from_stage);
    if (at >= source.stage_count) throw invalidState("every stage of the run closed; there is nothing to resume");

    await lockTasksOfUser(tx, user.userId, task.depends_on);
    const settings = await ensureSettings(tx, user.userId, DEFAULT_LIMITS);
    const gate = await classifyDeps(tx, task.depends_on);
    const base = {
      taskId: task.task_id,
      workflowSlug: source.workflow_slug,
      workflowVersion: source.workflow_version,
      workflowHash: source.workflow_hash,
      stageCount: source.stage_count,
      limits: limitsOf(settings),
      resumedFromRunId: source.run_id,
    };
    if (gate === "failed") {
      const run = await insertRun(tx, { ...base, status: "FAILED", reason: "DEPENDENCY_FAILED" });
      await queueNotification(tx, effects, { kind: "RUN_FAILED", runId: run.run_id, taskId: task.task_id, detail: "Run failed (DEPENDENCY_FAILED)" });
      await reevaluateDependents(tx, task.task_id, effects);
      return ok(await lockedRunBody(tx, run.run_id));
    }
    const run = await insertRun(tx, gate === "waiting" ? { ...base, status: "WAITING_FOR_DEPS" } : base);
    await carryStages(tx, source.run_id, run.run_id, at);
    if (gate === "ready") {
      await openStage(tx, run.run_id, index, at);
      await settleRun(tx, run.run_id, effects);
    }
    return ok(await lockedRunBody(tx, run.run_id));
  });
}
