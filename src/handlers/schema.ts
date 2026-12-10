// S6: requests answer 503 SCHEMA_MISMATCH while the database schema differs from the version the code expects.
import { SCHEMA_CHECK_TTL_MS } from "../config/defaults.ts";
import { ApiError } from "../domain/errors.ts";
import type { Sql } from "../repositories/db.ts";
import { EXPECTED_SCHEMA_VERSION, readSchemaVersion } from "../repositories/migrations.ts";

export function createSchemaGuard(sql: Sql, now: () => number = Date.now): () => Promise<void> {
  let confirmedAt: number | null = null;
  return async () => {
    if (confirmedAt !== null && now() - confirmedAt < SCHEMA_CHECK_TTL_MS) return;
    const version = await readSchemaVersion(sql);
    if (version !== EXPECTED_SCHEMA_VERSION) {
      confirmedAt = null;
      throw new ApiError("SCHEMA_MISMATCH", `database schema version ${version ?? "none"} differs from ${EXPECTED_SCHEMA_VERSION}; run pnpm migrate`);
    }
    confirmedAt = now();
  };
}
