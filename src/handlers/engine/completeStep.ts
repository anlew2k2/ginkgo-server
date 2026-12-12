// Applying a STEP completion to an active run (protocol §6, §8). Callers hold the run and attempt locks.
import { ApiError, invalidRequest } from "../../domain/errors.ts";
import { checkNodes } from "../../domain/completion.ts";
import type { AttemptRecord, RunRecord, RunWorkspaceRecord, StepRecord, WorkspaceRecord } from "../../domain/entities.ts";
import type { CompletionInput, NodeInput } from "../../domain/requests.ts";
import type { StepSource } from "../../domain/vocabulary.ts";
import { declaredSynthesis, findStage, type WorkflowIndex } from "../../domain/workflow.ts";
import { checkDeliveredBranches, sameWorkspaceSet } from "../../domain/workspaces.ts";
import type { Tx } from "../../repositories/db.ts";
import { closeStage, insertSteps, listSteps, queueMerge, recordHeadCommit, setStepStatus } from "../../repositories/graph.ts";
import { insertQuestion } from "../../repositories/questions.ts";
import { insertEvent, insertExclusion, reserveOrdinals, setRunReason, takeReplan } from "../../repositories/runs.ts";
import { takeQuestionNumber } from "../../repositories/tasks.ts";
import { insertRunWorkspaces, setDeliveredCommit } from "../../repositories/workspaces.ts";
import type { Effects } from "../context.ts";
import { queueNotification } from "../notifications.ts";
import { countStepFailure } from "./failures.ts";
import { failRun, finishRunDone, openStage, workflowIndexOf } from "./runState.ts";

interface StepApply {
  tx: Tx;
  run: RunRecord;
  attempt: AttemptRecord;
  step: StepRecord;
  /** The run's workspaces before this completion, in `position` order. */
  workspaces: readonly RunWorkspaceRecord[];
  body: CompletionInput;
  effects: Effects;
}

/**
 * Workspace rules of an active run, after the shape (set) rules: the run has no workspaces yet (409), and the set equals
 * the intent this step recorded (400). Then `branches_delivered` against the run's workspaces, or the set this
 * completion applies (400).
 */
export function checkStepWorkspaces(run: RunRecord, workspaces: readonly RunWorkspaceRecord[], step: StepRecord, body: CompletionInput): void {
  const set = body.workspaces;
  if (set !== null) {
    if (workspaces.length > 0) throw new ApiError("WORKSPACE_ALREADY_SET", "the run already has workspaces");
    const intent = run.intent;
    if (intent === null || intent.step_id !== step.step_id || !sameWorkspaceSet(intent.workspaces, set)) {
      throw invalidRequest("workspaces must equal the intent this step recorded (same entries, same order)");
    }
  }
  const branches = body.git?.branches_delivered ?? null;
  if (branches !== null) checkDeliveredBranches(branches, effectiveWorkspaces(workspaces, set));
}

function effectiveWorkspaces(workspaces: readonly WorkspaceRecord[], set: readonly WorkspaceRecord[] | null): readonly WorkspaceRecord[] {
  return set ?? workspaces;
}

async function addNodes(apply: StepApply, index: WorkflowIndex, nodes: readonly NodeInput[], source: StepSource): Promise<void> {
  const { tx, run, step } = apply;
  const stage = findStage(index, step.stage_index);
  const steps = await listSteps(tx, run.run_id);
  checkNodes(nodes, {
    stageId: stage.id,
    synthesisLocalId: declaredSynthesis(stage).id,
    existingKeys: new Set(steps.map((other) => other.step_id)),
    stageSteps: steps.filter((other) => other.stage_index === step.stage_index),
    repositories: new Set(effectiveWorkspaces(apply.workspaces, apply.body.workspaces).map((workspace) => workspace.repository)),
  });
  if (nodes.length === 0) return;
  const first = await reserveOrdinals(tx, run.run_id, nodes.length);
  await insertSteps(
    tx,
    run.run_id,
    nodes.map((node, offset) => ({
      step_id: `${stage.id}.${node.id}`,
      stage_index: step.stage_index,
      local_id: node.id,
      ordinal: first + offset,
      type: "task",
      source,
      instruction_step_id: null,
      depends_on: node.depends_on.map((dependency) => `${stage.id}.${dependency}`),
      writes_code: node.writes_code,
      repository: node.repository,
      actions: [...node.actions],
      content: node.content,
      resolves_step_id: null,
    })),
  );
}

/** Replan (O7): nodes with source REPLAN, then a new synthesis `<stage>.<synthesis>-<r>`. */
async function replan(apply: StepApply, index: WorkflowIndex, nodes: readonly NodeInput[]): Promise<void> {
  await addNodes(apply, index, nodes, "REPLAN");
  const stage = findStage(index, apply.step.stage_index);
  const synthesis = declaredSynthesis(stage);
  const round = await takeReplan(apply.tx, apply.run.run_id);
  const ordinal = await reserveOrdinals(apply.tx, apply.run.run_id, 1);
  await insertSteps(apply.tx, apply.run.run_id, [
    {
      step_id: `${stage.id}.${synthesis.id}-${round}`,
      stage_index: apply.step.stage_index,
      local_id: `${synthesis.id}-${round}`,
      ordinal,
      type: "synthesis",
      source: "REPLAN",
      instruction_step_id: synthesis.id,
      depends_on: [],
      writes_code: false,
      repository: null,
      actions: [...synthesis.actions],
      content: null,
      resolves_step_id: null,
    },
  ]);
}

/** Closes the stage with the synthesis result and opens the next one, or finishes the run. */
async function closeStageAndAdvance(apply: StepApply, index: WorkflowIndex, status: "PASS" | "NO_OP"): Promise<void> {
  const { tx, run, step, body } = apply;
  await closeStage(tx, run.run_id, step.stage_index, status, body.result_md);
  const next = step.stage_index + 1;
  if (next < run.stage_count) {
    await openStage(tx, run.run_id, index, next);
    return;
  }
  await finishRunDone(tx, run, apply.effects);
}

/** G7, MR7: each delivered branch sets its repository's delivered commit and records one event. */
async function deliverBranches(apply: StepApply): Promise<void> {
  const { tx, run, step, body } = apply;
  const branches = body.git?.branches_delivered ?? [];
  for (const delivered of branches) {
    await setDeliveredCommit(tx, run.run_id, delivered.repository, delivered.commit);
    await insertEvent(tx, run.run_id, "BRANCH_DELIVERED", {
      step_id: step.step_id,
      repository: delivered.repository,
      branch: delivered.branch,
      commit: delivered.commit,
    });
  }
  if (branches.length > 0) await setRunReason(tx, run.run_id, "BRANCH_DELIVERED");
}

async function applySuccess(apply: StepApply): Promise<void> {
  const { tx, run, step, body } = apply;
  const outcome = body.outcome === "NO_OP" ? "NO_OP" : "DONE";
  // Workspaces first: nodes may name their repositories (foreign key steps → run_workspaces).
  if (body.workspaces !== null) await insertRunWorkspaces(tx, run.run_id, body.workspaces);
  await deliverBranches(apply);
  const head = body.git?.head_commit ?? null;
  if (step.writes_code && head !== null) {
    if (step.repository !== null && head !== step.start_commit) await queueMerge(tx, run.run_id, step.step_id, head);
    else await recordHeadCommit(tx, run.run_id, step.step_id, head);
  }
  await setStepStatus(tx, run.run_id, [step.step_id], outcome);
  if (step.type !== "plan" && step.type !== "synthesis") return;
  const index = await workflowIndexOf(tx, run);
  if (step.type === "plan") {
    if (outcome === "DONE" && body.nodes !== null) await addNodes(apply, index, body.nodes, "PLAN");
    return;
  }
  if (outcome === "DONE" && body.nodes !== null && body.nodes.length > 0) {
    await replan(apply, index, body.nodes);
    return;
  }
  await closeStageAndAdvance(apply, index, outcome === "NO_OP" ? "NO_OP" : (body.stage_result ?? "PASS"));
}

async function applyFailure(apply: StepApply): Promise<void> {
  const { tx, run, attempt, step, body, effects } = apply;
  const cause = body.failure?.cause;
  if (cause === undefined) throw new Error("FAILED completion without failure");
  if (cause === "START_COMMIT_MISSING" || cause === "INTEGRATION_DIVERGED") {
    await setStepStatus(tx, run.run_id, [step.step_id], "FAILED");
    await failRun(tx, run, cause, effects);
    return;
  }
  if (cause === "NO_ACCESS") {
    if (attempt.worker_id !== null) await insertExclusion(tx, run.run_id, attempt.worker_id);
    await insertEvent(tx, run.run_id, "WORKER_EXCLUDED", { worker_id: attempt.worker_id, step_id: step.step_id });
    await setStepStatus(tx, run.run_id, [step.step_id], "READY");
    return;
  }
  await countStepFailure(tx, run, step, effects);
}

/** Applies a STEP outcome to a RUNNING or WAITING_FOR_HITL run; returns the opened question number, if any. */
export async function applyStepOutcome(apply: StepApply): Promise<number | null> {
  const { tx, run, attempt, step, body, effects } = apply;
  switch (body.outcome) {
    case "DONE":
    case "NO_OP":
      await applySuccess(apply);
      return null;
    case "NEEDS_HUMAN": {
      await setStepStatus(tx, run.run_id, [step.step_id], "WAITING_FOR_HITL");
      const number = await takeQuestionNumber(tx, run.task_id);
      await insertQuestion(tx, { taskId: run.task_id, number, runId: run.run_id, stepId: step.step_id, attemptId: attempt.attempt_id, body: body.result_md });
      await queueNotification(tx, effects, {
        kind: "QUESTION_OPENED",
        runId: run.run_id,
        taskId: run.task_id,
        detail: `Question #${number} opened on ${step.step_id}`,
      });
      return number;
    }
    case "FAILED":
      await applyFailure(apply);
      return null;
    case "CANCELLED":
      await setStepStatus(tx, run.run_id, [step.step_id], "READY");
      return null;
  }
  throw new Error(`unknown step outcome ${String(body.outcome)}`);
}
