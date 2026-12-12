// POST /run-statuses (NG10): the worker asks which of the runs it has folders for have ended, to clean those folders.
import type { RunStatus } from "../../domain/vocabulary.ts";
import { runStatusesForWorker } from "../../repositories/runs.ts";
import type { HandlerDeps, WorkerCaller } from "../context.ts";
import { expireLapsed } from "./expiry.ts";

export interface RunStatusView {
  run_id: string;
  status: RunStatus;
  finished_at: string | null;
}

/** Status of the given runs in which this worker has at least one attempt, by run id; other ids are omitted. */
export async function runStatuses(deps: HandlerDeps, worker: WorkerCaller, runIds: readonly string[]): Promise<{ runs: RunStatusView[] }> {
  const unique = [...new Set(runIds.map((runId) => runId.toLowerCase()))];
  await expireLapsed(deps, { runIds: unique });
  const runs = await runStatusesForWorker(deps.sql, worker.workerId, unique);
  return { runs: runs.map((run) => ({ run_id: run.run_id, status: run.status, finished_at: run.finished_at?.toISOString() ?? null })) };
}
