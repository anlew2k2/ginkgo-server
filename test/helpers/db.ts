// Disposable databases for tests: each test file creates its own database on the test PostgreSQL and drops it.
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { createPool, type Sql } from "../../src/repositories/db.ts";
import { migrate } from "../../src/repositories/migrations.ts";

export const ADMIN_URL = process.env["GINKGO_TEST_DATABASE_URL"] ?? "postgres://ginkgo:ginkgo@127.0.0.1:55434/ginkgo";
export const MIGRATIONS_DIR = fileURLToPath(new URL("../../migrations", import.meta.url));

export interface TestDatabase {
  url: string;
  sql: Sql;
  drop(): Promise<void>;
}

function withDatabase(url: string, database: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${database}`;
  return parsed.toString();
}

export async function createTestDatabase(options?: { migrate?: boolean }): Promise<TestDatabase> {
  const name = `ginkgo_test_${randomBytes(6).toString("hex")}`;
  const admin = postgres(ADMIN_URL, { max: 1, onnotice: false });
  try {
    await admin.unsafe(`create database ${name}`);
  } finally {
    await admin.end({ timeout: 5 });
  }
  const url = withDatabase(ADMIN_URL, name);
  const sql = createPool(url, { max: 10 });
  if (options?.migrate !== false) await migrate(sql, MIGRATIONS_DIR);
  return {
    url,
    sql,
    async drop() {
      await sql.end({ timeout: 5 });
      const cleanup = postgres(ADMIN_URL, { max: 1, onnotice: false });
      try {
        await cleanup.unsafe(`drop database if exists ${name} with (force)`);
      } finally {
        await cleanup.end({ timeout: 5 });
      }
    },
  };
}
