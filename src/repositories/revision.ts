// Read stamps (API 3.4, protocol §14): `as_of` is the database time of a read; a run's watermark is its latest
// transition id and event id. Ids are bigint, returned as decimal strings.
import { asDate, asString } from "../lib/decode.ts";
import type { Db, DbRow } from "./db.ts";

export interface Watermark {
  transition_id: string;
  event_id: string;
}

export interface RunRevision {
  as_of: Date;
  watermark: Watermark;
}

/** Database time of the read. */
export async function readAsOf(db: Db): Promise<Date> {
  const rows = await db<DbRow[]>`select clock_timestamp() as as_of`;
  return asDate(rows[0]?.["as_of"], "as_of");
}

/** The run's watermark and the read time, in one statement; "0" when the run has no transition or event yet. */
export async function readRunRevision(db: Db, runId: string): Promise<RunRevision> {
  const rows = await db<DbRow[]>`select clock_timestamp() as as_of,
      coalesce((select max(transition_id) from transitions where run_id = ${runId}), 0)::text as transition_id,
      coalesce((select max(event_id) from events where run_id = ${runId}), 0)::text as event_id`;
  const row = rows[0] ?? {};
  return {
    as_of: asDate(row["as_of"], "as_of"),
    watermark: { transition_id: asString(row["transition_id"], "watermark.transition_id"), event_id: asString(row["event_id"], "watermark.event_id") },
  };
}
