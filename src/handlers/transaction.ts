// Transactions whose outcome may be an error that must still commit (lazy lease expiry answers 409 LEASE_LOST
// after recording LEASE_LOST). Notifications are released only after a commit.
import type { ApiError } from "../domain/errors.ts";
import { inTransaction, type Tx } from "../repositories/db.ts";
import { Effects, type HandlerDeps } from "./context.ts";
import { releaseNotifications } from "./notifications.ts";

export type TxOutcome<T> = { ok: true; value: T } | { ok: false; error: ApiError };

export function ok<T>(value: T): TxOutcome<T> {
  return { ok: true, value };
}

export function committedError<T>(error: ApiError): TxOutcome<T> {
  return { ok: false, error };
}

/** Runs `fn` in a transaction, releases its notifications after commit, then returns or throws its outcome. */
export async function transact<T>(
  deps: HandlerDeps,
  cause: string,
  fn: (tx: Tx, effects: Effects) => Promise<TxOutcome<T>>,
): Promise<T> {
  const effects = new Effects();
  const outcome = await inTransaction(deps.sql, cause, (tx) => fn(tx, effects));
  releaseNotifications(deps, effects);
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}
