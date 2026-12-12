// Operational constants and the shared-settings defaults (O11).
import type { LimitsInput } from "../domain/requests.ts";

export const DEFAULT_LIMITS: Readonly<LimitsInput> = {
  step_attempts: 2,
  max_plan_steps: 50,
  max_replans: 20,
  step_timeout_minutes: 90,
};

/** Lease length at claim and heartbeat (W8). */
export const LEASE_SECONDS = 300;
/** Length of a worker's hold on a run, renewed by its claim, heartbeat and complete on that run (NG9). */
export const HOLD_SECONDS = 3600;
/** RUNNING attempts one worker may have at once, each in another run (NG8). */
export const MAX_RUNNING_ATTEMPTS_PER_WORKER = 2;
/** Lapsed attempts expired per claim or read (protocol §5). */
export const EXPIRY_BATCH = 20;
/** Registry cache TTL (WF16). */
export const REGISTRY_TTL_MS = 60_000;
/** Timeout of one HTTP fetch of the published workflow site. */
export const WORKFLOW_FETCH_TIMEOUT_MS = 10_000;
/** Webhook timeout (X4). */
export const WEBHOOK_TIMEOUT_MS = 5_000;
/** How long a confirmed schema version is trusted before it is read again. */
export const SCHEMA_CHECK_TTL_MS = 60_000;
