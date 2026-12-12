// What every handler receives: the database pool, the workflow catalog and the post-commit side-effect hooks.
import type { NotificationEvent } from "../domain/vocabulary.ts";
import type { Sql } from "../repositories/db.ts";
import type { WorkflowCatalog } from "./workflowCatalog.ts";

export interface WebhookPayload {
  event: NotificationEvent;
  task_id: string;
  run_id: string;
  summary: string;
}

export interface HandlerDeps {
  sql: Sql;
  catalog: WorkflowCatalog;
  /** Workflow site URL given to workers in GET /meta (GINKGO_WORKFLOWS_PUBLIC_URL, else GINKGO_WORKFLOWS_URL). */
  workflowsUrl: string;
  serverCommit: string;
  /** POSTs one webhook; rejects on failure or timeout. */
  sendWebhook: (url: string, payload: WebhookPayload) => Promise<void>;
  /** Runs work after the response, in process (fire-and-forget); must never throw. */
  background: (work: Promise<void>) => void;
}

export interface UserCaller {
  userId: string;
}

export interface WorkerCaller {
  workerId: string;
  userId: string;
  name: string;
  /** `X-WORKER-VERSION` of the request (G9). */
  version: string;
}

export interface PendingNotification extends WebhookPayload {
  user_id: string;
}

/** Side effects collected inside a transaction and released after it commits. */
export class Effects {
  readonly notifications: PendingNotification[] = [];
}
