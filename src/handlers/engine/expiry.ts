// Lazy expiry (protocol §5, S7, NG9): no background job; claims and reads expire what they touch. Attempt leases
// first (that may leave a run without a running attempt), then holds of runs that run nothing.
import { EXPIRY_BATCH } from "../../config/defaults.ts";
import { countRunningAttempts, findLapsedAttempts, lockAttempt } from "../../repositories/attempts.ts";
import { findLapsedHolds, holdPassed, lockRun } from "../../repositories/runs.ts";
import { isTerminalRun } from "../../domain/vocabulary.ts";
import type { HandlerDeps } from "../context.ts";
import { ok, transact } from "../transaction.ts";
import { expireAttempt } from "./failures.ts";
import { dropHolder, settleRun } from "./runState.ts";

type ExpiryFilter = { runIds?: readonly string[]; userId?: string; taskId?: string };

/** Expires up to EXPIRY_BATCH lapsed attempts, then up to EXPIRY_BATCH lapsed holds, matching the filter. */
export async function expireLapsed(deps: HandlerDeps, filter: ExpiryFilter): Promise<void> {
  const lapsed = await findLapsedAttempts(deps.sql, filter, EXPIRY_BATCH);
  for (const item of lapsed) {
    await transact(deps, "lease-expired", async (tx, effects) => {
      const run = await lockRun(tx, item.run_id);
      const attempt = await lockAttempt(tx, item.attempt_id);
      if (run === null || attempt === null || attempt.status !== "RUNNING" || !attempt.lease_passed) return ok(undefined);
      await expireAttempt(tx, run, attempt, effects);
      await settleRun(tx, run.run_id, effects);
      return ok(undefined);
    });
  }
  await expireHolds(deps, filter);
}

/** NG9: a held run whose hold passed and that runs no attempt goes back to the pool (RUN_RELEASED, by `lease`). */
async function expireHolds(deps: HandlerDeps, filter: ExpiryFilter): Promise<void> {
  const runIds = await findLapsedHolds(deps.sql, filter, EXPIRY_BATCH);
  for (const runId of runIds) {
    await transact(deps, "hold-expired", async (tx) => {
      const run = await lockRun(tx, runId);
      if (run === null || run.worker_id === null || isTerminalRun(run.status)) return ok(undefined);
      if (!(await holdPassed(tx, runId)) || (await countRunningAttempts(tx, runId)) > 0) return ok(undefined);
      await dropHolder(tx, run, "lease");
      return ok(undefined);
    });
  }
}
