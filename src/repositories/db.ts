// PostgreSQL access: the pool, transactions, and the row type every query returns. Only src/repositories/ imports
// this module's query surface; handlers receive `Db` values and pass them back to repository functions.
import postgres, { PostgresError } from "postgres";

export type Sql = postgres.Sql;
export type Tx = postgres.TransactionSql;
/** Any query surface: the pool or an open transaction. */
export type Db = postgres.Sql | postgres.TransactionSql;
/** Rows are decoded explicitly; never trust the driver's `any` row type. */
export type DbRow = Record<string, unknown>;

export function createPool(url: string, options?: { max?: number }): Sql {
  return postgres(url, {
    max: options?.max ?? 3,
    idle_timeout: 10,
    connect_timeout: 10,
    onnotice: false,
  });
}

/**
 * Runs `fn` in one transaction. `cause` is recorded on the `transitions` rows the transaction writes
 * (transaction-local setting `ginkgo.cause`).
 */
export async function inTransaction<T>(sql: Sql, cause: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
  const result = await sql.begin(async (tx) => {
    await tx`select set_config('ginkgo.cause', ${cause}, true)`;
    return { value: await fn(tx) };
  });
  return result.value;
}

/**
 * Runs `fn` in one read-only REPEATABLE READ transaction: every query sees the same snapshot, and nothing is locked
 * (plain reads must not lock run rows, protocol §13).
 */
export async function inReadSnapshot<T>(sql: Sql, fn: (tx: Tx) => Promise<T>): Promise<T> {
  const result = await sql.begin("isolation level repeatable read read only", async (tx) => ({ value: await fn(tx) }));
  return result.value;
}

/** Database time, used for every lease comparison (protocol §5). */
export async function databaseNow(db: Db): Promise<Date> {
  const rows = await db<DbRow[]>`select clock_timestamp() as now`;
  const value = rows[0]?.["now"];
  if (!(value instanceof Date)) throw new Error("clock_timestamp() did not return a timestamp");
  return value;
}

/** A JSON value parameter for a jsonb column (the driver serializes it once). */
export function jsonParam(db: Db, value: unknown): postgres.Parameter {
  if (typeof value !== "object" || value === null) throw new TypeError("jsonb parameters must be objects or arrays");
  return db.json(value);
}

export function isUniqueViolation(error: unknown): boolean {
  return error instanceof PostgresError && error.code === "23505";
}
