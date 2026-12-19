// Response bodies of the contract (docs/openapi.yaml components.schemas), built from records.
import type { QuestionRecord, RunRecord, SettingsRecord } from "../domain/entities.ts";
import type { LimitsInput } from "../domain/requests.ts";
import type { Priority, ReasonCode, RunReason, RunStatus, TaskSize, TaskStatus } from "../domain/vocabulary.ts";
import { isRecord } from "../lib/decode.ts";
import type { TaskView } from "../repositories/tasks.ts";

export interface QuestionView {
  number: number;
  step_id: string;
  /** `""` when the caller asked for no bodies; `body_bytes` still counts the stored body (API 3.4). */
  body: string;
  opened_at: string;
  body_omitted: boolean;
  body_bytes: number;
}

export interface TaskBody {
  task_id: string;
  content: string;
  priority: Priority;
  workflow: string;
  status: TaskStatus;
  reason: ReasonCode | null;
  open_questions: QuestionView[];
  latest_run_id: string | null;
  depends_on: string[];
  size: TaskSize | null;
  created_at: string;
  updated_at: string;
  status_since: string;
  latest_run_workflow_version: string | null;
}

/** The worker holding the run (NG1), by name; null while no worker holds it. */
export interface RunWorkerView {
  name: string;
}

export interface RunBody {
  run_id: string;
  task_id: string;
  status: RunStatus;
  reason: RunReason | null;
  workflow_slug: string;
  workflow_version: string;
  workflow_hash: string;
  limits: LimitsInput;
  worker: RunWorkerView | null;
  /** API 3.5: the run this run resumed, or null. */
  resumed_from_run_id: string | null;
  started_at: string;
  finished_at: string | null;
}

export interface SettingsBody extends LimitsInput {
  version: number;
  notify_webhook_url: string | null;
}

export function questionView(question: QuestionRecord, includeBody = true): QuestionView {
  return {
    number: question.number,
    step_id: question.step_id,
    body: includeBody ? question.body : "",
    opened_at: question.opened_at.toISOString(),
    body_omitted: !includeBody,
    body_bytes: Buffer.byteLength(question.body, "utf8"),
  };
}

/** Task reason (protocol §3): the run reason, else derived waiting codes. */
export function taskReason(view: TaskView): ReasonCode | null {
  if (view.run_reason !== null) return view.run_reason;
  if (view.run_status === "WAITING_FOR_HITL") return "WAITING_FOR_ANSWER";
  if (view.run_status === "WAITING_FOR_DEPS") return "WAITING_FOR_DEPENDENCIES";
  return null;
}

export function taskBody(view: TaskView, openQuestions: readonly QuestionRecord[], includeQuestionBodies = true): TaskBody {
  return {
    task_id: view.task.task_id,
    content: view.task.content,
    priority: view.task.priority,
    workflow: view.task.workflow_slug,
    status: view.status,
    reason: taskReason(view),
    open_questions: openQuestions.map((question) => questionView(question, includeQuestionBodies)),
    latest_run_id: view.latest_run_id,
    depends_on: [...view.task.depends_on],
    size: view.task.size,
    created_at: view.task.created_at.toISOString(),
    updated_at: view.task.updated_at.toISOString(),
    status_since: view.status_since.toISOString(),
    latest_run_workflow_version: view.latest_run_workflow_version,
  };
}

function upgradeStoredQuestion(question: unknown): unknown {
  if (!isRecord(question)) return question;
  const body = question["body"];
  return {
    ...question,
    body_omitted: Object.hasOwn(question, "body_omitted") ? question["body_omitted"] : false,
    body_bytes: Object.hasOwn(question, "body_bytes") || typeof body !== "string" ? question["body_bytes"] : Buffer.byteLength(body, "utf8"),
  };
}

/**
 * A Task body stored for an Idempotency-Key by an earlier API version, with the 3.4 fields it lacks filled from its
 * own data: `status_since` = its `created_at`, `latest_run_workflow_version` = null (a created task has no run). The
 * task is not re-read, so a replay stays a replay (K9). Bodies stored by 3.4 come back unchanged.
 */
export function upgradeStoredTask(stored: unknown): unknown {
  if (!isRecord(stored)) return stored;
  const questions = stored["open_questions"];
  return {
    ...stored,
    open_questions: Array.isArray(questions) ? questions.map(upgradeStoredQuestion) : questions,
    status_since: Object.hasOwn(stored, "status_since") ? stored["status_since"] : stored["created_at"],
    latest_run_workflow_version: Object.hasOwn(stored, "latest_run_workflow_version") ? stored["latest_run_workflow_version"] : null,
  };
}

/** `workerName` is the name of `run.worker_id`; null when the run has no worker (or the worker row is gone). */
export function runBody(run: RunRecord, workerName: string | null): RunBody {
  return {
    run_id: run.run_id,
    task_id: run.task_id,
    status: run.status,
    reason: run.reason,
    workflow_slug: run.workflow_slug,
    workflow_version: run.workflow_version,
    workflow_hash: run.workflow_hash,
    limits: { ...run.limits },
    worker: run.worker_id === null || workerName === null ? null : { name: workerName },
    resumed_from_run_id: run.resumed_from_run_id,
    started_at: run.started_at.toISOString(),
    finished_at: run.finished_at?.toISOString() ?? null,
  };
}

export function settingsBody(settings: SettingsRecord): SettingsBody {
  return {
    version: settings.version,
    step_attempts: settings.step_attempts,
    infra_attempts: settings.infra_attempts,
    max_plan_steps: settings.max_plan_steps,
    max_replans: settings.max_replans,
    step_timeout_minutes: settings.step_timeout_minutes,
    notify_webhook_url: settings.notify_webhook_url,
  };
}
