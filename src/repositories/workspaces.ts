// The repositories of a run (`run_workspaces`, MR1, MR10). Written only after `lockRun` in the same transaction
// (protocol §13); merge operations lock the row of the step's repository before reading it.
import type { PendingMergeRecord, RunWorkspaceRecord, WorkspaceRecord } from "../domain/entities.ts";
import { jsonParam, type Db, type DbRow } from "./db.ts";
import { decodeRunWorkspace } from "./rows.ts";

/** Inserts the set (position = index, integration_head = base_commit) and clears the run's intent (G1). */
export async function insertRunWorkspaces(db: Db, runId: string, set: readonly WorkspaceRecord[]): Promise<void> {
  for (const [position, workspace] of set.entries()) {
    await db`insert into run_workspaces (run_id, repository, position, base_branch, base_commit, integration_branch, integration_head)
      values (${runId}, ${workspace.repository}, ${position}, ${workspace.base_branch}, ${workspace.base_commit},
        ${workspace.integration_branch}, ${workspace.base_commit})`;
  }
  await db`update runs set intent = null where run_id = ${runId}`;
}

/** The run's workspaces in `position` order. */
export async function listRunWorkspaces(db: Db, runId: string): Promise<RunWorkspaceRecord[]> {
  const rows = await db<DbRow[]>`select * from run_workspaces where run_id = ${runId} order by position`;
  return rows.map(decodeRunWorkspace);
}

/** Workspaces of several runs in one query (GET /tasks/{id}/runs), keyed by run id, each in `position` order. */
export async function listWorkspacesOfRuns(db: Db, runIds: readonly string[]): Promise<Map<string, RunWorkspaceRecord[]>> {
  const byRun = new Map<string, RunWorkspaceRecord[]>(runIds.map((runId) => [runId, []]));
  if (runIds.length === 0) return byRun;
  const rows = await db<DbRow[]>`select * from run_workspaces where run_id = any(${[...runIds]}::uuid[]) order by run_id, position`;
  for (const row of rows) byRun.get(String(row["run_id"]))?.push(decodeRunWorkspace(row));
  return byRun;
}

/** Locks one repository row of a run for a compare-and-set (MR5). */
export async function lockRunWorkspace(db: Db, runId: string, repository: string): Promise<RunWorkspaceRecord | null> {
  const rows = await db<DbRow[]>`select * from run_workspaces where run_id = ${runId} and repository = ${repository} for update`;
  const row = rows[0];
  return row === undefined ? null : decodeRunWorkspace(row);
}

export async function setRepoPendingMerge(db: Db, runId: string, repository: string, pending: PendingMergeRecord | null): Promise<void> {
  await db`update run_workspaces set pending_merge = ${pending === null ? null : jsonParam(db, pending)}::jsonb
    where run_id = ${runId} and repository = ${repository}`;
}

/** Records a merge in one repository: new integration head, no pending merge. */
export async function advanceRepoIntegrationHead(db: Db, runId: string, repository: string, head: string): Promise<void> {
  await db`update run_workspaces set integration_head = ${head}, pending_merge = null where run_id = ${runId} and repository = ${repository}`;
}

/** G7, MR7: the integration head the last stage's synthesis verified on origin. */
export async function setDeliveredCommit(db: Db, runId: string, repository: string, commit: string): Promise<void> {
  await db`update run_workspaces set delivered_commit = ${commit} where run_id = ${runId} and repository = ${repository}`;
}
