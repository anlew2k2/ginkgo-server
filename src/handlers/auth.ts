// Bearer token authentication (X1, protocol §2): sha256 lookup, constant-time compare, user vs worker kinds.
import { ApiError } from "../domain/errors.ts";
import { digestsEqual, sha256Hex } from "../lib/hash.ts";
import { findUserByTokenHash, findWorkerByTokenHash } from "../repositories/identity.ts";
import type { HandlerDeps, UserCaller, WorkerCaller } from "./context.ts";

const USER_PREFIX = "gk_u_";
const WORKER_PREFIX = "gk_w_";

function unauthorized(): ApiError {
  return new ApiError("UNAUTHORIZED", "missing or unknown token");
}

function bearer(authorization: string | null): string {
  const match = authorization === null ? null : /^Bearer\s+(\S+)\s*$/i.exec(authorization);
  const token = match?.[1];
  if (token === undefined) throw unauthorized();
  return token;
}

export async function authenticateUser(deps: HandlerDeps, authorization: string | null): Promise<UserCaller> {
  const token = bearer(authorization);
  if (!token.startsWith(USER_PREFIX)) throw unauthorized();
  const hash = sha256Hex(token);
  const user = await findUserByTokenHash(deps.sql, hash);
  if (user === null || !digestsEqual(user.token_hash, hash)) throw unauthorized();
  return { userId: user.user_id };
}

export async function authenticateWorker(
  deps: HandlerDeps,
  authorization: string | null,
  workerVersion: string | null,
): Promise<WorkerCaller> {
  const token = bearer(authorization);
  if (!token.startsWith(WORKER_PREFIX)) throw unauthorized();
  const hash = sha256Hex(token);
  const worker = await findWorkerByTokenHash(deps.sql, hash);
  if (worker === null || !digestsEqual(worker.token_hash, hash)) throw unauthorized();
  const version = workerVersion?.trim() ?? "";
  // The contract lists no 400 for several worker operations; a missing version is treated as incomplete identity.
  if (version.length === 0 || version.length > 64) throw new ApiError("UNAUTHORIZED", "X-WORKER-VERSION is required (1-64 characters)");
  return { workerId: worker.worker_id, userId: worker.user_id, name: worker.name, version };
}
