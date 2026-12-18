// Helpers of the API 3.4 monitoring-read suites: setup guards, cursors, database timestamps and fixture times.
import type { CallResult, Harness } from "./harness.ts";

/** Throws unless the call answered `status` (setup code runs outside test blocks, where `expect` does not belong). */
export function must(reply: CallResult, status: number, what: string): CallResult {
  if (reply.status !== status) throw new Error(`${what}: expected ${status}, got ${reply.status} ${reply.text}`);
  return reply;
}

/** The canonical opaque cursor (unpadded base64url) of the given payload text. */
export function cursorOf(text: string): string {
  return Buffer.from(text, "utf8").toString("base64url");
}

/** A timestamp read from the database, as the API renders it at millisecond precision; null stays null. */
export function iso(value: unknown): string | null {
  if (value === null) return null;
  if (!(value instanceof Date)) throw new Error(`expected a timestamp, got ${JSON.stringify(value)}`);
  return value.toISOString();
}

/** The value of a one-row, one-column query that renders a timestamp at microsecond precision as `t`. */
export async function microseconds(rows: Promise<ReadonlyArray<Record<string, unknown>>>): Promise<string> {
  const value = (await rows)[0]?.["t"];
  if (typeof value !== "string") throw new Error(`expected a timestamp text, got ${JSON.stringify(value)}`);
  return value;
}

/** SQL text rendering a timestamptz expression in UTC with microseconds, e.g. `2026-03-01T10:00:00.123456Z`. */
export const US_FORMAT = 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"';

/** Status of one attempt, read from the table. */
export async function attemptStatus(h: Harness, attemptId: string): Promise<string> {
  const rows = await h.db.sql`select status from attempts where attempt_id = ${attemptId}`;
  return String(rows[0]?.["status"]);
}

/** The worker holding a run (null when none), read from the table. */
export async function holderOf(h: Harness, runId: string): Promise<string | null> {
  const rows = await h.db.sql`select worker_id from runs where run_id = ${runId}`;
  const holder = rows[0]?.["worker_id"];
  return typeof holder === "string" ? holder : null;
}

/** Makes `workerId` hold the run with a hold that passed a second ago and no attempt running (a lapsed hold). */
export async function lapsedHold(h: Harness, runId: string, workerId: string): Promise<void> {
  await h.db.sql`update runs set worker_id = ${workerId}, hold_expires_at = clock_timestamp() - interval '1 second' where run_id = ${runId}`;
}
