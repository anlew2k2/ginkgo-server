// Idempotency-Key records (protocol §12).
import { asInteger, asString } from "../lib/decode.ts";
import { jsonParam, type Db, type DbRow } from "./db.ts";

export interface StoredResponse {
  request_hash: string;
  status: number;
  body: unknown;
}

/** Serializes requests that use the same key, for the rest of the transaction. */
export async function lockIdempotencyKey(db: Db, userId: string, operation: string, key: string): Promise<void> {
  await db`select pg_advisory_xact_lock(hashtextextended(${`${userId}:${operation}:${key}`}, 0))`;
}

export async function findIdempotencyKey(db: Db, userId: string, operation: string, key: string): Promise<StoredResponse | null> {
  const rows = await db<DbRow[]>`select request_hash, status, body from idempotency_keys
    where user_id = ${userId} and operation = ${operation} and key = ${key}`;
  const row = rows[0];
  if (row === undefined) return null;
  return {
    request_hash: asString(row["request_hash"], "idempotency_keys.request_hash"),
    status: asInteger(row["status"], "idempotency_keys.status"),
    body: row["body"],
  };
}

export async function storeIdempotencyKey(
  db: Db,
  record: { userId: string; operation: string; key: string; requestHash: string; status: number; body: unknown },
): Promise<void> {
  await db`insert into idempotency_keys (user_id, operation, key, request_hash, status, body)
    values (${record.userId}, ${record.operation}, ${record.key}, ${record.requestHash}, ${record.status}, ${jsonParam(db, record.body)}::jsonb)`;
}
