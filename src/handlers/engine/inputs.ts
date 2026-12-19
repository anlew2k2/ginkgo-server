// GET /attempts/{id}/inputs?ref= (O2, X2): only refs listed in the claim, only while the lease is held.
import { notFound } from "../../domain/errors.ts";
import {
  renderAttempts,
  renderTranscript,
  renderUpstream,
  runResultOf,
  type EarlierRunTranscript,
  type TranscriptEntry,
  type UpstreamTask,
} from "../../domain/inputs.ts";
import type { AttemptRecord, QuestionRecord } from "../../domain/entities.ts";
import { earlierAttempts, findAttempt } from "../../repositories/attempts.ts";
import type { Db } from "../../repositories/db.ts";
import { findStep, listStages, listSteps, stepResult } from "../../repositories/graph.ts";
import { questionsOfEarlierRuns, questionsOfRun } from "../../repositories/questions.ts";
import { findRun, listRunsOfTask } from "../../repositories/runs.ts";
import { findTask } from "../../repositories/tasks.ts";
import type { HandlerDeps, WorkerCaller } from "../context.ts";
import { committedError, ok, transact } from "../transaction.ts";
import { checkLease, leaseLost, lockOwnedAttempt } from "./attemptAccess.ts";

function entry(question: QuestionRecord): TranscriptEntry {
  return { number: question.number, step_id: question.step_id, body: question.body, answer: question.answer, closed: question.closed_at !== null };
}

async function render(tx: Db, run: { run_id: string; task_id: string }, attempt: AttemptRecord, ref: string): Promise<string> {
  if (ref === "task") {
    const task = await findTask(tx, run.task_id);
    return task?.content ?? "";
  }
  if (ref === "upstream") {
    const task = await findTask(tx, run.task_id);
    const upstream: UpstreamTask[] = [];
    for (const dependencyId of task?.depends_on ?? []) {
      const dependency = await findTask(tx, dependencyId);
      const newest = (await listRunsOfTask(tx, dependencyId))[0];
      upstream.push({
        task_id: dependencyId,
        content: dependency?.content ?? "",
        run: newest === undefined ? null : { run_id: newest.run_id, status: newest.status, result_md: runResultOf(await listStages(tx, newest.run_id)) },
      });
    }
    return renderUpstream(upstream);
  }
  if (ref === "transcript") {
    const questions = await questionsOfRun(tx, run.run_id);
    // Earlier runs of a restarted task come first, so the agent does not ask again what the user already answered.
    const earlierRuns = new Map<string, EarlierRunTranscript & { entries: TranscriptEntry[] }>();
    for (const item of await questionsOfEarlierRuns(tx, run.run_id)) {
      const known = earlierRuns.get(item.run_id);
      if (known === undefined) earlierRuns.set(item.run_id, { run_id: item.run_id, status: item.run_status, entries: [entry(item.question)] });
      else known.entries.push(entry(item.question));
    }
    return renderTranscript(questions.map(entry), [...earlierRuns.values()]);
  }
  if (ref === "attempts") {
    const earlier = await earlierAttempts(tx, run.run_id, attempt.step_id, attempt);
    return renderAttempts(
      earlier.map((a) => ({
        status: a.status,
        cause: a.failure_cause,
        detail: a.failure_detail,
        release: a.released_by === null ? null : { by: a.released_by, reason: a.release_reason },
      })),
    );
  }
  if (ref.startsWith("stages/")) {
    const stageId = ref.slice("stages/".length);
    const stage = (await listStages(tx, run.run_id)).find((candidate) => candidate.stage_id === stageId);
    return stage?.result_md ?? "";
  }
  if (ref.startsWith("deps/")) return (await stepResult(tx, run.run_id, ref.slice("deps/".length))) ?? "";
  if (ref === "plan") {
    const step = await findStep(tx, run.run_id, attempt.step_id);
    const plan = (await listSteps(tx, run.run_id)).find((other) => other.stage_index === step?.stage_index && other.type === "plan");
    return plan === undefined ? "" : ((await stepResult(tx, run.run_id, plan.step_id)) ?? "");
  }
  return "";
}

/**
 * Reads take no run lock while the lease is live, so they never make claims skip the run or queue behind heartbeats.
 * Only a lapsed lease goes through the locked path that expires the attempt (and answers 409 LEASE_LOST).
 */
export async function readInput(deps: HandlerDeps, worker: WorkerCaller, attemptId: string, ref: string): Promise<string> {
  const attempt = await findAttempt(deps.sql, attemptId);
  if (attempt === null || attempt.worker_id !== worker.workerId) throw notFound("attempt");
  if (attempt.status !== "RUNNING") throw leaseLost();
  if (attempt.lease_passed) {
    return transact(deps, "read-input", async (tx, effects) => {
      const locked = await lockOwnedAttempt(tx, worker, attemptId);
      const lost = await checkLease(tx, locked, effects);
      if (lost !== null) return committedError(lost);
      if (!locked.attempt.input_refs.includes(ref)) throw notFound("input");
      return ok(await render(tx, locked.run, locked.attempt, ref));
    });
  }
  if (!attempt.input_refs.includes(ref)) throw notFound("input");
  const run = await findRun(deps.sql, attempt.run_id);
  if (run === null) throw notFound("attempt");
  return render(deps.sql, run, attempt, ref);
}
