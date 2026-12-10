// POST /tasks/{id}/answers (O6): each answer on its own; a question that is not open gets 409 in its result.
import { notFound } from "../domain/errors.ts";
import type { AnswerInput } from "../domain/requests.ts";
import { canonicalJson, sha256Hex } from "../lib/hash.ts";
import { findStep, setStepStatus } from "../repositories/graph.ts";
import { answerQuestion, lockQuestion } from "../repositories/questions.ts";
import { findActiveRunOfTask, lockRun } from "../repositories/runs.ts";
import { findTask } from "../repositories/tasks.ts";
import type { HandlerDeps, UserCaller } from "./context.ts";
import { settleRun } from "./engine/runState.ts";
import { idempotent, replayIfKnown, type JsonResult } from "./idempotency.ts";

export interface AnswerResult {
  question: number;
  status: 200 | 409;
  error?: { code: "QUESTION_NOT_OPEN"; message: string };
}

export async function answerQuestions(
  deps: HandlerDeps,
  user: UserCaller,
  taskId: string,
  answers: readonly AnswerInput[],
  key: string,
): Promise<JsonResult> {
  const task = await findTask(deps.sql, taskId);
  if (task === null || task.user_id !== user.userId) throw notFound("task");
  const ref = { userId: user.userId, operation: "answerQuestions", key, requestHash: sha256Hex(canonicalJson({ taskId, answers })) };
  const replay = await replayIfKnown(deps, ref);
  if (replay !== null) return replay;
  return idempotent(deps, "answer", ref, async (tx, effects) => {
    const active = await findActiveRunOfTask(tx, taskId);
    const run = active === null ? null : await lockRun(tx, active.run_id);
    const accepting = run !== null && (run.status === "RUNNING" || run.status === "WAITING_FOR_HITL");
    const results: AnswerResult[] = [];
    for (const answer of answers) {
      const question = await lockQuestion(tx, taskId, answer.question);
      if (!accepting || question === null || question.closed_at !== null || question.run_id !== run.run_id) {
        results.push({ question: answer.question, status: 409, error: { code: "QUESTION_NOT_OPEN", message: `question #${answer.question} is not open` } });
        continue;
      }
      await answerQuestion(tx, taskId, answer.question, answer.text);
      const step = await findStep(tx, run.run_id, question.step_id);
      if (step?.status === "WAITING_FOR_HITL") await setStepStatus(tx, run.run_id, [step.step_id], "READY");
      results.push({ question: answer.question, status: 200 });
    }
    if (run !== null) await settleRun(tx, run.run_id, effects);
    return { status: 200, body: { results } };
  });
}
