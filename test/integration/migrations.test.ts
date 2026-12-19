import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EXPECTED_SCHEMA_VERSION, listMigrations, migrate, readSchemaVersion } from "../../src/repositories/migrations.ts";
import { createTestDatabase, MIGRATIONS_DIR, type TestDatabase } from "../helpers/db.ts";

describe("migrations", () => {
  let db: TestDatabase;
  beforeAll(async () => {
    db = await createTestDatabase({ migrate: false });
  });
  afterAll(async () => {
    await db.drop();
  });

  it("expects the latest migration file version", () => {
    const files = listMigrations(MIGRATIONS_DIR);
    expect(files.at(-1)?.version).toBe(EXPECTED_SCHEMA_VERSION);
  });

  it("applies once, then is a no-op, also when run concurrently", async () => {
    expect(await readSchemaVersion(db.sql)).toBeNull();
    const results = await Promise.all([migrate(db.sql, MIGRATIONS_DIR), migrate(db.sql, MIGRATIONS_DIR)]);
    expect(results.flat().toSorted((a, b) => a - b)).toEqual([1, 2, 3]);
    expect(await readSchemaVersion(db.sql)).toBe(EXPECTED_SCHEMA_VERSION);
    expect(await migrate(db.sql, MIGRATIONS_DIR)).toEqual([]);
  });

  it("upgrades a populated schema 2 database to 3 without changing existing rows' meaning (API 3.5)", async () => {
    const populated = await createTestDatabase({ migrate: false });
    const v2 = mkdtempSync(join(tmpdir(), "ginkgo-migrations-v2-"));
    try {
      for (const file of listMigrations(MIGRATIONS_DIR).filter((migration) => migration.version <= 2)) {
        copyFileSync(file.path, join(v2, file.name));
      }
      expect(await migrate(populated.sql, v2)).toEqual([1, 2]);
      const [user] = await populated.sql`insert into users (name, token_hash) values ('old', ${"a".repeat(64)}) returning user_id`;
      await populated.sql`insert into settings (user_id, version, step_attempts, max_plan_steps, max_replans, step_timeout_minutes)
        values (${user?.["user_id"]}, 3, 4, 50, 20, 90)`;
      const [task] = await populated.sql`insert into tasks (user_id, content, priority, workflow_slug, updated_at)
        values (${user?.["user_id"]}, 'old task', 'low', 'quick', '2026-12-01T00:00:00Z') returning task_id`;
      expect(await migrate(populated.sql, MIGRATIONS_DIR)).toEqual([3]);
      const [settings] = await populated.sql`select step_attempts, infra_attempts, version from settings`;
      expect(settings).toMatchObject({ step_attempts: 4, infra_attempts: 6, version: 3 });
      const [migrated] = await populated.sql`select content_updated_at = updated_at as same from tasks where task_id = ${task?.["task_id"]}`;
      expect(migrated?.["same"]).toBe(true);
    } finally {
      rmSync(v2, { recursive: true, force: true });
      await populated.drop();
    }
  });
});
