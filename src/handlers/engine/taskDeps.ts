// Task-dependency gate helpers (FD4). Promotion lives in runState to avoid circular imports.
import type { RunStatus } from "../../domain/vocabulary.ts";
import type { Db } from "../../repositories/db.ts";
import { listRunsOfTask } from "../../repositories/runs.ts";

/** Latest run status of a dependency task; null when the task has never been started. */
export async function latestRunStatus(db: Db, taskId: string): Promise<RunStatus | null> {
  const [latest] = await listRunsOfTask(db, taskId);
  return latest?.status ?? null;
}

export type DepGate = "ready" | "waiting" | "failed";

/** Classify whether a task's depends_on allow its run to become RUNNING. */
export async function classifyDeps(db: Db, dependsOn: readonly string[]): Promise<DepGate> {
  let waiting = false;
  for (const depId of dependsOn) {
    const status = await latestRunStatus(db, depId);
    if (status === "FAILED" || status === "CANCELLED") return "failed";
    if (status !== "DONE") waiting = true;
  }
  return waiting ? "waiting" : "ready";
}
