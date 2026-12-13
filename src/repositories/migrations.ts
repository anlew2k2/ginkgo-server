// Schema migrations: SQL files `NNN_name.sql` in migrations/, applied by `pnpm migrate` (never at startup, S6).
// One transaction per version, serialized by a transaction-scoped advisory lock.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { DbRow, Sql } from "./db.ts";

/** The schema version this code expects. Bump it with every new migration file. */
export const EXPECTED_SCHEMA_VERSION = 2;

const MIGRATION_LOCK_KEY = 7_311_042_901;

export interface MigrationFile {
  version: number;
  name: string;
  path: string;
}

export function listMigrations(directory: string): MigrationFile[] {
  return readdirSync(directory)
    .map((name) => /^([0-9]{3})_[a-z0-9_]+\.sql$/.exec(name))
    .filter((match): match is RegExpExecArray => match !== null)
    .map((match) => ({ version: Number(match[1]), name: match[0], path: join(directory, match[0]) }))
    .toSorted((a, b) => a.version - b.version);
}

/** Applies every missing version in order; returns the versions applied by this call. */
export async function migrate(sql: Sql, directory: string): Promise<number[]> {
  const applied: number[] = [];
  for (const file of listMigrations(directory)) {
    const text = readFileSync(file.path, "utf8");
    const didApply = await sql.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(${MIGRATION_LOCK_KEY}::bigint)`;
      await tx`create table if not exists schema_migrations (
        version integer primary key,
        name text not null,
        applied_at timestamptz not null default clock_timestamp()
      )`;
      const existing = await tx<DbRow[]>`select 1 from schema_migrations where version = ${file.version}`;
      if (existing.length > 0) return false;
      await tx.unsafe(text);
      await tx`insert into schema_migrations (version, name) values (${file.version}, ${file.name})`;
      return true;
    });
    if (didApply) applied.push(file.version);
  }
  return applied;
}

/** Highest applied version, or null when the schema_migrations table does not exist. */
export async function readSchemaVersion(sql: Sql): Promise<number | null> {
  const table = await sql<DbRow[]>`select to_regclass('schema_migrations') is not null as present`;
  if (table[0]?.["present"] !== true) return null;
  const rows = await sql<DbRow[]>`select max(version) as version from schema_migrations`;
  const version = rows[0]?.["version"];
  return typeof version === "number" ? version : null;
}
