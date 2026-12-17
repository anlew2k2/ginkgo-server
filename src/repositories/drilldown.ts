// Reads of the run drill-down (API 3.4): one stage by id, the attempts of one step, a cached workflow version as
// stored. Plain reads without locks.
import type { AttemptRecord, StageRecord } from "../domain/entities.ts";
import { asRecord, asString, type UnknownRecord } from "../lib/decode.ts";
import type { Db, DbRow } from "./db.ts";
import { decodeAttempt, decodeStage } from "./rows.ts";

export async function findStageOfRun(db: Db, runId: string, stageId: string): Promise<StageRecord | null> {
  const rows = await db<DbRow[]>`select * from stages where run_id = ${runId} and stage_id = ${stageId}`;
  const row = rows[0];
  return row === undefined ? null : decodeStage(row);
}

/**
 * Every attempt of one step by (started_at, attempt_id), without the texts a step view never shows: `result_md`,
 * `request_hash` and `response` read as null, so a long history costs only its summaries.
 */
export async function listAttemptSummariesOfStep(db: Db, runId: string, stepId: string): Promise<AttemptRecord[]> {
  const rows = await db<DbRow[]>`select a.attempt_id, a.run_id, a.step_id, a.worker_id, a.worker_name, a.worker_version,
      a.workflow_version, a.status, a.lease_expires_at, a.lease_expires_at <= clock_timestamp() as lease_passed, a.input_refs,
      a.failure_cause, a.failure_detail, a.released_by, a.release_reason, a.usage, null::text as result_md,
      null::text as request_hash, null::jsonb as response, a.started_at, a.finished_at
    from attempts a
    where a.run_id = ${runId} and a.step_id = ${stepId}
    order by a.started_at, a.attempt_id`;
  return rows.map(decodeAttempt);
}

/** A cached workflow version with its index as stored (a JSON object), not decoded into the engine's shape. */
export interface StoredWorkflowVersion {
  slug: string;
  version: string;
  hash: string;
  description: string;
  index: UnknownRecord;
}

export async function findStoredWorkflowVersion(db: Db, slug: string, version: string): Promise<StoredWorkflowVersion | null> {
  const rows = await db<DbRow[]>`select slug, version, hash, description, index from workflow_versions where slug = ${slug} and version = ${version}`;
  const row = rows[0];
  if (row === undefined) return null;
  return {
    slug: asString(row["slug"], "workflow_versions.slug"),
    version: asString(row["version"], "workflow_versions.version"),
    hash: asString(row["hash"], "workflow_versions.hash"),
    description: asString(row["description"], "workflow_versions.description"),
    index: asRecord(row["index"], "workflow_versions.index"),
  };
}
