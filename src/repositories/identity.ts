// Users and workers looked up by token hash (protocol §2).
import type { UserRecord, WorkerRecord } from "../domain/entities.ts";
import { asString } from "../lib/decode.ts";
import type { Db, DbRow } from "./db.ts";

export async function findUserByTokenHash(db: Db, tokenHash: string): Promise<UserRecord | null> {
  const rows = await db<DbRow[]>`select user_id, name, token_hash from users where token_hash = ${tokenHash}`;
  const row = rows[0];
  if (row === undefined) return null;
  return {
    user_id: asString(row["user_id"], "users.user_id"),
    name: asString(row["name"], "users.name"),
    token_hash: asString(row["token_hash"], "users.token_hash"),
  };
}

export async function findWorkerByTokenHash(db: Db, tokenHash: string): Promise<WorkerRecord | null> {
  const rows = await db<DbRow[]>`select worker_id, user_id, name, token_hash from workers where token_hash = ${tokenHash}`;
  const row = rows[0];
  if (row === undefined) return null;
  return {
    worker_id: asString(row["worker_id"], "workers.worker_id"),
    user_id: asString(row["user_id"], "workers.user_id"),
    name: asString(row["name"], "workers.name"),
    token_hash: asString(row["token_hash"], "workers.token_hash"),
  };
}

/** K38: `last_seen_at` moves on claim and heartbeat. */
export async function touchWorker(db: Db, workerId: string): Promise<void> {
  await db`update workers set last_seen_at = clock_timestamp() where worker_id = ${workerId}`;
}

/** Names of the given workers, keyed by id (run views, NG1). Unknown ids are absent. */
export async function workerNames(db: Db, workerIds: readonly string[]): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  if (workerIds.length === 0) return names;
  const rows = await db<DbRow[]>`select worker_id, name from workers where worker_id = any(${[...workerIds]}::uuid[])`;
  for (const row of rows) names.set(asString(row["worker_id"], "workers.worker_id"), asString(row["name"], "workers.name"));
  return names;
}
