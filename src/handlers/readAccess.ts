// Authorize-then-expire (A19, protocol §14): every user operation on one task, run or attempt resolves ownership
// through tasks.user_id first, only then expires lapsed leases and holds of that task or run, and checks ownership
// again before it reads. A foreign or missing id answers 404 with nothing expired.
import type { AttemptRecord, RunRecord, TaskRecord } from "../domain/entities.ts";
import { notFound } from "../domain/errors.ts";
import { findAttemptOfUser } from "../repositories/attempts.ts";
import type { Db } from "../repositories/db.ts";
import { findRunOfUser } from "../repositories/runs.ts";
import { findTask } from "../repositories/tasks.ts";
import type { HandlerDeps, UserCaller } from "./context.ts";
import { expireLapsed } from "./engine/expiry.ts";

async function taskOfUser(db: Db, user: UserCaller, taskId: string): Promise<TaskRecord> {
  const task = await findTask(db, taskId);
  if (task === null || task.user_id !== user.userId) throw notFound("task");
  return task;
}

async function runOfUser(db: Db, user: UserCaller, runId: string): Promise<RunRecord> {
  const run = await findRunOfUser(db, runId, user.userId);
  if (run === null) throw notFound("run");
  return run;
}

async function attemptOfUser(db: Db, user: UserCaller, attemptId: string): Promise<AttemptRecord> {
  const attempt = await findAttemptOfUser(db, attemptId, user.userId);
  if (attempt === null) throw notFound("attempt");
  return attempt;
}

/** The caller's task after expiring lapsed work of its runs. */
export async function authorizeTask(deps: HandlerDeps, user: UserCaller, taskId: string): Promise<TaskRecord> {
  await taskOfUser(deps.sql, user, taskId);
  await expireLapsed(deps, { taskId });
  return taskOfUser(deps.sql, user, taskId);
}

/** The caller's run after expiring its lapsed lease and hold. */
export async function authorizeRun(deps: HandlerDeps, user: UserCaller, runId: string): Promise<RunRecord> {
  await runOfUser(deps.sql, user, runId);
  await expireLapsed(deps, { runIds: [runId] });
  return runOfUser(deps.sql, user, runId);
}

/** An attempt of the caller's task (never by worker) and its run, after expiring that run's lapsed work. */
export async function authorizeAttempt(deps: HandlerDeps, user: UserCaller, attemptId: string): Promise<{ attempt: AttemptRecord; run: RunRecord }> {
  const before = await attemptOfUser(deps.sql, user, attemptId);
  const run = await authorizeRun(deps, user, before.run_id);
  return { attempt: await attemptOfUser(deps.sql, user, attemptId), run };
}
