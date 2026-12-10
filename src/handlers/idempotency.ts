// Idempotency keys (K9, protocol §12): same key and body replays the stored response; another body is a conflict.
import { ApiError } from "../domain/errors.ts";
import type { Tx } from "../repositories/db.ts";
import { findIdempotencyKey, lockIdempotencyKey, storeIdempotencyKey } from "../repositories/idempotency.ts";
import type { Effects, HandlerDeps } from "./context.ts";
import { ok, transact } from "./transaction.ts";

export interface JsonResult {
  status: number;
  body: unknown;
}

export interface IdempotencyKeyRef {
  userId: string;
  operation: string;
  key: string;
  requestHash: string;
}

function conflict(): ApiError {
  return new ApiError("IDEMPOTENCY_CONFLICT", "the Idempotency-Key was used with a different request");
}

/** A stored response for the key, without locking (fast path before any network I/O). */
export async function replayIfKnown(deps: HandlerDeps, ref: IdempotencyKeyRef | null): Promise<JsonResult | null> {
  if (ref === null) return null;
  const stored = await findIdempotencyKey(deps.sql, ref.userId, ref.operation, ref.key);
  if (stored === null) return null;
  if (stored.request_hash !== ref.requestHash) throw conflict();
  return { status: stored.status, body: stored.body };
}

/** Runs `operation` once per key: under the key's lock, replays a stored response or stores the new one. */
export async function idempotent(
  deps: HandlerDeps,
  cause: string,
  ref: IdempotencyKeyRef | null,
  operation: (tx: Tx, effects: Effects) => Promise<JsonResult>,
): Promise<JsonResult> {
  return transact(deps, cause, async (tx, effects) => {
    if (ref === null) return ok(await operation(tx, effects));
    await lockIdempotencyKey(tx, ref.userId, ref.operation, ref.key);
    const stored = await findIdempotencyKey(tx, ref.userId, ref.operation, ref.key);
    if (stored !== null) {
      if (stored.request_hash !== ref.requestHash) throw conflict();
      return ok({ status: stored.status, body: stored.body });
    }
    const result = await operation(tx, effects);
    await storeIdempotencyKey(tx, { ...ref, status: result.status, body: result.body });
    return ok(result);
  });
}
