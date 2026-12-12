// Webhook notifications (X4): sent after commit, best effort, never retried.
import type { NotificationEvent } from "../domain/vocabulary.ts";
import type { Db } from "../repositories/db.ts";
import { insertEvent } from "../repositories/runs.ts";
import { webhookUrls } from "../repositories/settings.ts";
import { findTask } from "../repositories/tasks.ts";
import type { Effects, HandlerDeps } from "./context.ts";

const SUMMARY_LIMIT = 500;

function title(content: string): string {
  const line = content.split("\n").find((candidate) => candidate.trim().length > 0) ?? "";
  return line
    .replace(/^#+\s*/, "")
    .trim()
    .slice(0, 200);
}

/** Records the event row (with `payload` besides the summary) and queues the webhook for after commit. */
export async function queueNotification(
  tx: Db,
  effects: Effects,
  event: { kind: NotificationEvent; runId: string; taskId: string; detail: string; payload?: Record<string, unknown> },
): Promise<void> {
  const task = await findTask(tx, event.taskId);
  if (task === null) throw new Error(`task ${event.taskId} of run ${event.runId} is missing`);
  const summary = `${event.detail} — task "${title(task.content)}"`.slice(0, SUMMARY_LIMIT);
  await insertEvent(tx, event.runId, event.kind, { ...event.payload, summary });
  effects.notifications.push({ event: event.kind, task_id: task.task_id, run_id: event.runId, summary, user_id: task.user_id });
}

/** Sends the queued notifications in the background; failures are logged without payloads. */
export function releaseNotifications(deps: HandlerDeps, effects: Effects): void {
  if (effects.notifications.length === 0) return;
  const pending = [...effects.notifications];
  const work = (async () => {
    const urls = await webhookUrls(deps.sql, [...new Set(pending.map((item) => item.user_id))]);
    await Promise.all(
      pending.map(async (item) => {
        const url = urls.get(item.user_id);
        if (url === undefined) return;
        const { user_id: _userId, ...payload } = item;
        try {
          await deps.sendWebhook(url, payload);
        } catch (error) {
          console.warn(`webhook ${item.event} for run ${item.run_id} failed: ${error instanceof Error ? error.message : "unknown"}`);
        }
      }),
    );
  })();
  deps.background(
    work.catch((error: unknown) => {
      console.warn(`webhook dispatch failed: ${error instanceof Error ? error.message : "unknown"}`);
    }),
  );
}
