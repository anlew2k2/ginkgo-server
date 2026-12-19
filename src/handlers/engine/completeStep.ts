// Applying a completion to an active run (protocol §6, §8). Callers hold the run and attempt locks.
import { checkNodes } from "../../domain/completion.ts";
import { invalidRequest, invalidState } from "../../domain/errors.ts";
import type { AttemptRecord, RunRecord, StepRecord } from "../../domain/entities.ts";
import type { CompletionInput, NodeInput } from "../../domain/requests.ts";
import { budgetOf, type StepSource } from "../../domain/vocabulary.ts";
import { declaredSynthesis, findStage, type WorkflowIndex } from "../../domain/workflow.ts";
import type { Tx } from "../../repositories/db.ts";
import { closeStage, insertSteps, listSteps, setStepStatus } from "../../repositories/graph.ts";
import { insertQuestion } from "../../repositories/questions.ts";
import { reserveOrdinals, takeReplan } from "../../repositories/runs.ts";
import { takeQuestionNumber } from "../../repositories/tasks.ts";
import type { Effects } from "../context.ts";
import { queueNotification } from "../notifications.ts";
import { countStepFailure } from "./failures.ts";
import { failRun, finishRunDone, openStage, workflowIndexOf } from "./runState.ts";

interface StepApply {
  tx: Tx;
  run: RunRecord;
  attempt: AttemptRecord;
  step: StepRecord;
  body: CompletionInput;
  effects: Effects;
}

async function addNodes(apply: StepApply, index: WorkflowIndex, nodes: readonly NodeInput[], source: StepSource): Promise<void> {
  const { tx, run, step } = apply;
  // R-9 (API 3.5): the server enforces the plan budget the claim announced, so a worker that skips its own check cannot
  // grow a run without bound.
  if (nodes.length > run.limits.max_plan_steps) {
    throw invalidRequest(`a completion may add at most max_plan_steps (${run.limits.max_plan_steps}) nodes; it has ${nodes.length}`);
  }
  const stage = findStage(index, step.stage_index);
  const steps = await listSteps(tx, run.run_id);
  checkNodes(nodes, {
    stageId: stage.id,
    synthesisLocalId: declaredSynthesis(stage).id,
    existingKeys: new Set(steps.map((other) => other.step_id)),
    stageSteps: steps.filter((other) => other.stage_index === step.stage_index),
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
      actions: [...node.actions],
      content: node.content,
    })),
  );
}

/** Replan (O7): nodes with source REPLAN, then a new synthesis `<stage>.<synthesis>-<r>`. */
async function replan(apply: StepApply, index: WorkflowIndex, nodes: readonly NodeInput[]): Promise<void> {
  // R-9 (API 3.5): the replan budget of the run (`replans_left` in the claim) is enforced here too.
  if (apply.run.replans_used >= apply.run.limits.max_replans) {
    throw invalidState(`the run has used its ${apply.run.limits.max_replans} replans (max_replans)`);
  }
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
      actions: [...synthesis.actions],
      content: null,
    },
  ]);
}

/** Closes the stage with the synthesis result and opens the next one, or finishes the run (after the last stage, or
 * at once with `finish_run`). */
async function closeStageAndAdvance(apply: StepApply, index: WorkflowIndex, status: "PASS" | "NO_OP"): Promise<void> {
  const { tx, run, step, body } = apply;
  await closeStage(tx, run.run_id, step.stage_index, status, body.result_md);
  const next = step.stage_index + 1;
  const isLast = next >= run.stage_count;
  if (!isLast && !body.finish_run) {
    await openStage(tx, run.run_id, index, next);
    return;
  }
  await finishRunDone(tx, run, apply.effects, isLast ? null : findStage(index, step.stage_index).id);
}

async function applySuccess(apply: StepApply): Promise<void> {
  const { tx, run, step, body } = apply;
  const outcome = body.outcome === "NO_OP" ? "NO_OP" : "DONE";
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
      if (body.failure?.cause === "BLOCKED") {
        // NG11: the agent concluded it cannot do the step. Not retried; its report becomes the failed stage's result.
        await setStepStatus(tx, run.run_id, [step.step_id], "FAILED");
        await failRun(tx, run, "STEP_BLOCKED", effects, body.result_md);
        return null;
      }
      if (body.failure === null) throw new Error("a FAILED completion without a failure passed the shape rules");
      await countStepFailure(tx, run, step, budgetOf(body.failure.cause), effects);
      return null;
    case "CANCELLED":
      await setStepStatus(tx, run.run_id, [step.step_id], "READY");
      return null;
  }
  throw new Error(`unknown step outcome ${String(body.outcome)}`);
}
