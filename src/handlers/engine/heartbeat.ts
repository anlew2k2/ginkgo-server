// Heartbeat (W8, O3): renews the attempt's lease and the worker's hold on the run (NG9).
import { LEASE_SECONDS } from "../../config/defaults.ts";
import { extendLease } from "../../repositories/attempts.ts";
import { touchWorker } from "../../repositories/identity.ts";
import { extendHold } from "../../repositories/runs.ts";
import type { HandlerDeps, WorkerCaller } from "../context.ts";
import { committedError, ok, transact } from "../transaction.ts";
import { checkLease, lockOwnedAttempt } from "./attemptAccess.ts";

export interface HeartbeatResult {
  lease_expires_at: string;
  cancel_requested: boolean;
}

export async function heartbeat(deps: HandlerDeps, worker: WorkerCaller, attemptId: string): Promise<HeartbeatResult> {
  return transact(deps, "heartbeat", async (tx, effects) => {
    const locked = await lockOwnedAttempt(tx, worker, attemptId);
    await touchWorker(tx, worker.workerId);
    const lost = await checkLease(tx, locked, effects);
    if (lost !== null) return committedError(lost);
    const expires = await extendLease(tx, attemptId, LEASE_SECONDS);
    await extendHold(tx, locked.run.run_id, worker.workerId);
    return ok({ lease_expires_at: expires.toISOString(), cancel_requested: locked.run.status !== "RUNNING" && locked.run.status !== "WAITING_FOR_HITL" });
  });
}
