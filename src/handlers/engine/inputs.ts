// GET /attempts/{id}/inputs?ref= (O2, X2): only refs listed in the claim, only while the lease is held.
import { notFound } from "../../domain/errors.ts";
import { renderAttempts, renderTranscript } from "../../domain/inputs.ts";
import { earlierAttempts } from "../../repositories/attempts.ts";
import type { Tx } from "../../repositories/db.ts";
import { findStep, listStages, listSteps, stepResult } from "../../repositories/graph.ts";
import { questionsOfRun } from "../../repositories/questions.ts";
import { findTask } from "../../repositories/tasks.ts";
import type { HandlerDeps, WorkerCaller } from "../context.ts";
import { committedError, ok, transact } from "../transaction.ts";
import { checkLease, lockOwnedAttempt, type LockedAttempt } from "./attemptAccess.ts";

async function render(tx: Tx, { run, attempt }: LockedAttempt, ref: string): Promise<string> {
  if (ref === "task") {
    const task = await findTask(tx, run.task_id);
    return task?.content ?? "";
  }
  if (ref === "transcript") {
    const questions = await questionsOfRun(tx, run.run_id);
    return renderTranscript(questions.map((q) => ({ number: q.number, step_id: q.step_id, body: q.body, answer: q.answer })));
  }
  if (ref === "attempts") {
    if (attempt.step_id === null) return renderAttempts([]);
    const earlier = await earlierAttempts(tx, run.run_id, attempt.step_id, attempt);
    return renderAttempts(earlier.map((a) => ({ status: a.status, cause: a.failure_cause, detail: a.failure_detail })));
  }
  if (ref.startsWith("stages/")) {
    const stageId = ref.slice("stages/".length);
    const stage = (await listStages(tx, run.run_id)).find((candidate) => candidate.stage_id === stageId);
    return stage?.result_md ?? "";
  }
  if (ref.startsWith("deps/")) return (await stepResult(tx, run.run_id, ref.slice("deps/".length))) ?? "";
  if (ref === "plan" && attempt.step_id !== null) {
    const step = await findStep(tx, run.run_id, attempt.step_id);
    const plan = (await listSteps(tx, run.run_id)).find((other) => other.stage_index === step?.stage_index && other.type === "plan");
    return plan === undefined ? "" : ((await stepResult(tx, run.run_id, plan.step_id)) ?? "");
  }
  return "";
}

export async function readInput(deps: HandlerDeps, worker: WorkerCaller, attemptId: string, ref: string): Promise<string> {
  return transact(deps, "read-input", async (tx, effects) => {
    const locked = await lockOwnedAttempt(tx, worker, attemptId);
    const lost = await checkLease(tx, locked, effects);
    if (lost !== null) return committedError(lost);
    if (!locked.attempt.input_refs.includes(ref)) throw notFound("input");
    return ok(await render(tx, locked, ref));
  });
}
