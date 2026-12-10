// Heartbeat (W8, O3) and integration-branch intents (G1).
import { LEASE_SECONDS } from "../../config/defaults.ts";
import { ApiError, invalidRequest, invalidState } from "../../domain/errors.ts";
import type { IntentRecord } from "../../domain/entities.ts";
import type { WorkspaceInput } from "../../domain/requests.ts";
import { extendLease } from "../../repositories/attempts.ts";
import { databaseNow } from "../../repositories/db.ts";
import { findStep } from "../../repositories/graph.ts";
import { touchWorker } from "../../repositories/identity.ts";
import { setRunIntent } from "../../repositories/runs.ts";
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

function sameIntent(a: IntentRecord, stepId: string, b: WorkspaceInput): boolean {
  return (
    a.step_id === stepId &&
    a.repository === b.repository &&
    a.base_branch === b.base_branch &&
    a.base_commit === b.base_commit &&
    a.integration_branch === b.integration_branch
  );
}

export async function recordIntent(
  deps: HandlerDeps,
  worker: WorkerCaller,
  attemptId: string,
  input: WorkspaceInput,
): Promise<IntentRecord> {
  if (input.integration_branch === "ginkgo" || input.integration_branch.startsWith("ginkgo/")) {
    throw invalidRequest("integration_branch may not be under ginkgo/");
  }
  return transact(deps, "intent", async (tx, effects) => {
    const locked = await lockOwnedAttempt(tx, worker, attemptId);
    const lost = await checkLease(tx, locked, effects);
    if (lost !== null) return committedError(lost);
    const { run, attempt } = locked;
    const step = attempt.step_id === null ? null : await findStep(tx, run.run_id, attempt.step_id);
    if (attempt.kind !== "STEP" || step === null || step.type !== "synthesis") {
      throw invalidState("intents are accepted only from a synthesis STEP attempt");
    }
    if (run.workspace !== null) throw new ApiError("WORKSPACE_ALREADY_SET", "the run already has a workspace");
    if (run.intent !== null && sameIntent(run.intent, step.step_id, input)) return ok(run.intent);
    const recordedAt = await databaseNow(tx);
    const intent: IntentRecord = { step_id: step.step_id, ...input, recorded_at: recordedAt.toISOString() };
    await setRunIntent(tx, run.run_id, intent);
    return ok(intent);
  });
}
