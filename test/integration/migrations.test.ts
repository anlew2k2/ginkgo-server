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
});
