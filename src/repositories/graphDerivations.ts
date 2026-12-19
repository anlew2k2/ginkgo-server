// The run graph's derived fields (domain/runGraph.ts GraphDerivations), computed in SQL so timestamps compare at full
// microsecond precision, and the bounded reads of one step's or one attempt's view. Plain reads without locks.
import type { AttemptRecord } from "../domain/entities.ts";
import type { GraphDerivations } from "../domain/runGraph.ts";
import { asInteger, asNullableString, asString } from "../lib/decode.ts";
import type { Db, DbRow } from "./db.ts";
import { decodeAttempt } from "./rows.ts";

/** Columns of an attempt summary: everything but the texts a list never shows (they read as null). */
const SUMMARY_COLUMNS = `a.attempt_id, a.run_id, a.step_id, a.worker_id, a.worker_name, a.worker_version, a.workflow_version,
  a.status, a.lease_expires_at, a.lease_expires_at <= clock_timestamp() as lease_passed, a.input_refs, a.failure_cause,
  a.failure_detail, a.released_by, a.release_reason, a.usage, null::text as result_md, null::text as request_hash,
  null::jsonb as response, a.started_at, a.finished_at`;

/** Origin of each step of a run, or of one step when `stepId` is given. */
async function origins(db: Db, runId: string, stepId: string | null): Promise<Map<string, string | null>> {
  const rows = await db<DbRow[]>`select s.step_id,
      case s.source
        when 'PLAN' then (select p.step_id from steps p
          where p.run_id = s.run_id and p.stage_index = s.stage_index and p.type = 'plan' and p.step_id <> s.step_id
          order by p.ordinal limit 1)
        when 'REPLAN' then (select y.step_id from steps y
          where y.run_id = s.run_id and y.stage_index = s.stage_index and y.type = 'synthesis' and y.status = 'DONE'
            and y.step_id <> s.step_id and y.updated_at <= s.created_at
          order by y.updated_at desc, y.ordinal limit 1)
      end as origin_step_id
    from steps s
    where s.run_id = ${runId} ${stepId === null ? db`` : db`and s.step_id = ${stepId}`}`;
  return new Map(rows.map((row) => [asString(row["step_id"], "steps.step_id"), asNullableString(row["origin_step_id"], "origin_step_id")]));
}

/** Result attempt of each step of a run that has one, or of one step; the order of `graph.stepResult`. */
async function results(db: Db, runId: string, stepId: string | null): Promise<Map<string, string>> {
  const rows = await db<DbRow[]>`select distinct on (a.step_id) a.step_id, a.attempt_id::text as attempt_id
    from attempts a
    where a.run_id = ${runId} and a.status in ('DONE', 'NO_OP') ${stepId === null ? db`` : db`and a.step_id = ${stepId}`}
    order by a.step_id, a.finished_at desc, a.started_at desc, a.attempt_id`;
  return new Map(rows.map((row) => [asString(row["step_id"], "attempts.step_id"), asString(row["attempt_id"], "attempts.attempt_id")]));
}

/** Every derivation of a run's graph (getRun). */
export async function readRunDerivations(db: Db, runId: string): Promise<GraphDerivations> {
  const numberRows = await db<DbRow[]>`select attempt_id::text as attempt_id,
      row_number() over (partition by step_id order by started_at, attempt_id)::int as number
    from attempts where run_id = ${runId}`;
  return {
    origins: await origins(db, runId, null),
    results: await results(db, runId, null),
    numbers: new Map(numberRows.map((row) => [asString(row["attempt_id"], "attempts.attempt_id"), asInteger(row["number"], "number")])),
  };
}

export interface StepAttemptsPage {
  /** The newest attempts of the step, oldest first, as summaries. */
  attempts: AttemptRecord[];
  /** Derivations of the step and of the attempts returned. */
  derived: GraphDerivations;
  total: number;
}

/**
 * The newest `limit` attempts of one step by (started_at, attempt_id), returned oldest first with their numbers, the
 * step's attempt total, origin and result attempt. Only `limit` rows reach the server, however long the history.
 */
export async function readStepAttempts(db: Db, runId: string, stepId: string, limit: number): Promise<StepAttemptsPage> {
  const rows = await db<DbRow[]>`select * from (
      select ${db.unsafe(SUMMARY_COLUMNS)},
        row_number() over (order by a.started_at, a.attempt_id)::int as number,
        count(*) over ()::int as total
      from attempts a
      where a.run_id = ${runId} and a.step_id = ${stepId}
    ) ranked
    order by ranked.started_at desc, ranked.attempt_id desc
    limit ${limit}`;
  const newestFirst = rows.map((row) => ({ attempt: decodeAttempt(row), number: asInteger(row["number"], "number") }));
  const oldestFirst = newestFirst.toReversed();
  return {
    attempts: oldestFirst.map((entry) => entry.attempt),
    derived: {
      origins: await origins(db, runId, stepId),
      results: await results(db, runId, stepId),
      numbers: new Map(oldestFirst.map((entry) => [entry.attempt.attempt_id, entry.number])),
    },
    total: rows[0] === undefined ? 0 : asInteger(rows[0]["total"], "total"),
  };
}

/** Number of one attempt in its step: how many attempts of the step start before it or with it, by (started_at, id). */
export async function readAttemptNumber(db: Db, attemptId: string): Promise<number> {
  const rows = await db<DbRow[]>`select count(*)::int as number
    from attempts a join attempts b on b.run_id = a.run_id and b.step_id = a.step_id
      and (b.started_at, b.attempt_id) <= (a.started_at, a.attempt_id)
    where a.attempt_id = ${attemptId}`;
  return asInteger(rows[0]?.["number"], "number");
}
