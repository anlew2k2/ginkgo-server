// Cache of released workflow versions (WF17).
import { decodeWorkflowIndex, type WorkflowIndex } from "../domain/workflow.ts";
import { asString } from "../lib/decode.ts";
import { jsonParam, type Db, type DbRow } from "./db.ts";

export interface WorkflowVersionRecord {
  slug: string;
  version: string;
  hash: string;
  description: string;
  index: WorkflowIndex;
}

function decode(row: DbRow): WorkflowVersionRecord {
  return {
    slug: asString(row["slug"], "workflow_versions.slug"),
    version: asString(row["version"], "workflow_versions.version"),
    hash: asString(row["hash"], "workflow_versions.hash"),
    description: asString(row["description"], "workflow_versions.description"),
    index: decodeWorkflowIndex(row["index"]),
  };
}

export async function findWorkflowVersion(db: Db, slug: string, version: string): Promise<WorkflowVersionRecord | null> {
  const rows = await db<DbRow[]>`select * from workflow_versions where slug = ${slug} and version = ${version}`;
  const row = rows[0];
  return row === undefined ? null : decode(row);
}

/** Inserts the version unless another request stored it first; returns the stored row. */
export async function storeWorkflowVersion(db: Db, record: WorkflowVersionRecord): Promise<WorkflowVersionRecord> {
  await db`insert into workflow_versions (slug, version, hash, description, index)
    values (${record.slug}, ${record.version}, ${record.hash}, ${record.description}, ${jsonParam(db, record.index)}::jsonb)
    on conflict (slug, version) do nothing`;
  const stored = await findWorkflowVersion(db, record.slug, record.version);
  if (stored === null) throw new Error(`workflow version ${record.slug}/${record.version} is missing after insert`);
  return stored;
}
