// Heartbeat (W8, O3) and integration-branch intents (G1, MR3).
import { LEASE_SECONDS } from "../../config/defaults.ts";
import { ApiError, invalidState } from "../../domain/errors.ts";
import type { IntentRecord } from "../../domain/entities.ts";
import type { WorkspaceInput } from "../../domain/requests.ts";
import { checkWorkspaceSet, sameWorkspaceSet } from "../../domain/workspaces.ts";
import { extendLease } from "../../repositories/attempts.ts";
import { databaseNow } from "../../repositories/db.ts";
import { findStep } from "../../repositories/graph.ts";
import { touchWorker } from "../../repositories/identity.ts";
import { setRunIntent } from "../../repositories/runs.ts";
import { listRunWorkspaces } from "../../repositories/workspaces.ts";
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
    return ok({ lease_expires_at: expires.toISOString(), cancel_requested: locked.run.status !== "RUNNING" && locked.run.status !== "WAITING_FOR_HITL" });
  });
}

/**
 * Records the whole set as the run's intent (last one wins). The same set from the same step returns the stored intent
 * unchanged (idempotent). 409 WORKSPACE_ALREADY_SET once the run has workspaces.
 */
export async function recordIntent(deps: HandlerDeps, worker: WorkerCaller, attemptId: string, workspaces: readonly WorkspaceInput[]): Promise<IntentRecord> {
  checkWorkspaceSet(workspaces);
  return transact(deps, "intent", async (tx, effects) => {
    const locked = await lockOwnedAttempt(tx, worker, attemptId);
    const lost = await checkLease(tx, locked, effects);
    if (lost !== null) return committedError(lost);
    const { run, attempt } = locked;
    const step = attempt.step_id === null ? null : await findStep(tx, run.run_id, attempt.step_id);
    if (attempt.kind !== "STEP" || step === null || step.type !== "synthesis") {
      throw invalidState("intents are accepted only from a synthesis STEP attempt");
    }
    if ((await listRunWorkspaces(tx, run.run_id)).length > 0) throw new ApiError("WORKSPACE_ALREADY_SET", "the run already has workspaces");
    if (run.intent !== null && run.intent.step_id === step.step_id && sameWorkspaceSet(run.intent.workspaces, workspaces)) return ok(run.intent);
    const recordedAt = await databaseNow(tx);
    const intent: IntentRecord = {
      step_id: step.step_id,
      recorded_at: recordedAt.toISOString(),
      workspaces: workspaces.map((workspace) => ({
        repository: workspace.repository,
        base_branch: workspace.base_branch,
        base_commit: workspace.base_commit,
        integration_branch: workspace.integration_branch,
      })),
    };
    await setRunIntent(tx, run.run_id, intent);
    return ok(intent);
  });
}
