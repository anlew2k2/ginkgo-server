// Reads of the run drill-down (API 3.4): one stage by id or index, a cached workflow version as stored. Plain reads
// without locks.
import type { StageRecord } from "../domain/entities.ts";
import { asRecord, asString, type UnknownRecord } from "../lib/decode.ts";
import type { Db, DbRow } from "./db.ts";
import { decodeStage } from "./rows.ts";

export async function findStageOfRun(db: Db, runId: string, stageId: string): Promise<StageRecord | null> {
  const rows = await db<DbRow[]>`select * from stages where run_id = ${runId} and stage_id = ${stageId}`;
  const row = rows[0];
  return row === undefined ? null : decodeStage(row);
}

/** The stage id of a run's stage index. */
export async function findStageIdOfIndex(db: Db, runId: string, stageIndex: number): Promise<string | null> {
  const rows = await db<DbRow[]>`select stage_id from stages where run_id = ${runId} and stage_index = ${stageIndex}`;
  const row = rows[0];
  return row === undefined ? null : asString(row["stage_id"], "stages.stage_id");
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
