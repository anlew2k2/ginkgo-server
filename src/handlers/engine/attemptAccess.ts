// Ownership and lease checks shared by every worker write on an attempt (protocol §2, §5).
import { ApiError, notFound } from "../../domain/errors.ts";
import type { AttemptRecord, RunRecord } from "../../domain/entities.ts";
import { findAttemptOwner, lockAttempt } from "../../repositories/attempts.ts";
import type { Db } from "../../repositories/db.ts";
import { lockRun } from "../../repositories/runs.ts";
import type { Effects, WorkerCaller } from "../context.ts";
import { expireAttempt } from "./failures.ts";
import { settleRun } from "./runState.ts";

export interface LockedAttempt {
  run: RunRecord;
  attempt: AttemptRecord;
}

/** Locks the attempt's run, then the attempt. 404 unless the attempt exists and belongs to the worker. */
export async function lockOwnedAttempt(tx: Db, worker: WorkerCaller, attemptId: string): Promise<LockedAttempt> {
  const owner = await findAttemptOwner(tx, attemptId);
  if (owner === null || owner.worker_id !== worker.workerId) throw notFound("attempt");
  const run = await lockRun(tx, owner.run_id);
  const attempt = await lockAttempt(tx, attemptId);
  if (run === null || attempt === null) throw notFound("attempt");
  return { run, attempt };
}

export function leaseLost(): ApiError {
  return new ApiError("LEASE_LOST", "the attempt no longer holds its lease");
}

/**
 * Null when the attempt is RUNNING with a live lease. Otherwise the LEASE_LOST error to answer with; a passed lease
 * is expired first (that change must commit).
 */
export async function checkLease(tx: Db, locked: LockedAttempt, effects: Effects): Promise<ApiError | null> {
  if (locked.attempt.status !== "RUNNING") return leaseLost();
  if (!locked.attempt.lease_passed) return null;
  await expireAttempt(tx, locked.run, locked.attempt, effects);
  await settleRun(tx, locked.run.run_id, effects);
  return leaseLost();
}
