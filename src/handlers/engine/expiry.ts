// Lazy lease expiry (protocol §5, S7): no background job; claims and reads expire what they touch.
import { EXPIRY_BATCH } from "../../config/defaults.ts";
import { findLapsedAttempts, lockAttempt } from "../../repositories/attempts.ts";
import { lockRun } from "../../repositories/runs.ts";
import type { HandlerDeps } from "../context.ts";
import { ok, transact } from "../transaction.ts";
import { expireAttempt } from "./failures.ts";
import { settleRun } from "./runState.ts";

/** Expires up to EXPIRY_BATCH lapsed attempts matching the filter, one transaction each. */
export async function expireLapsed(
  deps: HandlerDeps,
  filter: { runIds?: readonly string[]; userId?: string; taskId?: string },
): Promise<void> {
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
}
