// Pages of a run's status history (`transitions`) and domain events (`events`) after an id, up to a bound; plain
// reads without locks. Ids are bigint and travel as decimal strings; ordering uses the bigint column, never the text
// alias ("100" sorts before "99").
import type { StoredRunEvent } from "../domain/timeline.ts";
import { asDate, asNullableString, asOneOf, asString } from "../lib/decode.ts";
import type { Db, DbRow } from "./db.ts";

const ENTITY_KINDS = ["run", "stage", "step", "attempt"] as const;

/** Largest bigint id: a cursor id beyond it names no row, so the query is bounded by it instead. */
const BIGINT_MAX = 9223372036854775807n;

export interface TransitionRecord {
  transition_id: string;
  entity_kind: (typeof ENTITY_KINDS)[number];
  entity_id: string;
  from_status: string | null;
  to_status: string;
  cause: string | null;
  at: Date;
}

export interface IdRange {
  /** Exclusive lower bound. */
  after: string;
  /** Inclusive upper bound. */
  upTo: string;
  limit: number;
}

function bounded(id: string): string {
  const value = BigInt(id);
  return (value > BIGINT_MAX ? BIGINT_MAX : value).toString();
}

export async function listTransitionsPage(db: Db, runId: string, range: IdRange): Promise<TransitionRecord[]> {
  const rows = await db<DbRow[]>`select transition_id::text as transition_id, entity_kind, entity_id, from_status, to_status, cause, at
    from transitions
    where run_id = ${runId} and transition_id > ${bounded(range.after)}::bigint and transition_id <= ${bounded(range.upTo)}::bigint
    order by transitions.transition_id limit ${range.limit}`;
  return rows.map((row) => ({
    transition_id: asString(row["transition_id"], "transitions.transition_id"),
    entity_kind: asOneOf(row["entity_kind"], ENTITY_KINDS, "transitions.entity_kind"),
    entity_id: asString(row["entity_id"], "transitions.entity_id"),
    from_status: asNullableString(row["from_status"], "transitions.from_status"),
    to_status: asString(row["to_status"], "transitions.to_status"),
    cause: asNullableString(row["cause"], "transitions.cause"),
    at: asDate(row["at"], "transitions.at"),
  }));
}

export async function listEventsPage(db: Db, runId: string, range: IdRange): Promise<StoredRunEvent[]> {
  const rows = await db<DbRow[]>`select event_id::text as event_id, kind, payload, created_at
    from events
    where run_id = ${runId} and event_id > ${bounded(range.after)}::bigint and event_id <= ${bounded(range.upTo)}::bigint
    order by events.event_id limit ${range.limit}`;
  return rows.map((row) => ({
    event_id: asString(row["event_id"], "events.event_id"),
    kind: asString(row["kind"], "events.kind"),
    created_at: asDate(row["created_at"], "events.created_at"),
    payload: row["payload"],
  }));
}
