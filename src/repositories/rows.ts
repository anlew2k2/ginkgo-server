// Row decoders: every repository result passes through one of these before leaving src/repositories/.
import type { AttemptRecord, QuestionRecord, RunRecord, SettingsRecord, StageRecord, StepRecord, TaskRecord } from "../domain/entities.ts";
import type { UsageInput } from "../domain/requests.ts";
import {
  ATTEMPT_STATUSES,
  FAILURE_CAUSES,
  PRIORITIES,
  RELEASERS,
  RUN_REASONS,
  RUN_STATUSES,
  TASK_SIZES,
  STAGE_STATUSES,
  STEP_SOURCES,
  STEP_STATUSES,
  STEP_TYPES,
} from "../domain/vocabulary.ts";
import { asBoolean, asDate, asInteger, asNullableDate, asNullableOneOf, asNullableString, asOneOf, asRecord, asString, asStringArray } from "../lib/decode.ts";
import { optionalUsageFields } from "../domain/usage.ts";
import type { DbRow } from "./db.ts";

export function decodeSettings(row: DbRow): SettingsRecord {
  return {
    version: asInteger(row["version"], "settings.version"),
    step_attempts: asInteger(row["step_attempts"], "settings.step_attempts"),
    infra_attempts: asInteger(row["infra_attempts"], "settings.infra_attempts"),
    max_plan_steps: asInteger(row["max_plan_steps"], "settings.max_plan_steps"),
    max_replans: asInteger(row["max_replans"], "settings.max_replans"),
    step_timeout_minutes: asInteger(row["step_timeout_minutes"], "settings.step_timeout_minutes"),
    notify_webhook_url: asNullableString(row["notify_webhook_url"], "settings.notify_webhook_url"),
  };
}

export function decodeTask(row: DbRow): TaskRecord {
  return {
    task_id: asString(row["task_id"], "tasks.task_id"),
    user_id: asString(row["user_id"], "tasks.user_id"),
    content: asString(row["content"], "tasks.content"),
    priority: asOneOf(row["priority"], PRIORITIES, "tasks.priority"),
    workflow_slug: asString(row["workflow_slug"], "tasks.workflow_slug"),
    depends_on: asStringArray(row["depends_on"] ?? [], "tasks.depends_on"),
    size: asNullableOneOf(row["size"], TASK_SIZES, "tasks.size"),
    created_at: asDate(row["created_at"], "tasks.created_at"),
    updated_at: asDate(row["updated_at"], "tasks.updated_at"),
    content_updated_at: asDate(row["content_updated_at"], "tasks.content_updated_at"),
  };
}

export function decodeRun(row: DbRow): RunRecord {
  return {
    run_id: asString(row["run_id"], "runs.run_id"),
    task_id: asString(row["task_id"], "runs.task_id"),
    status: asOneOf(row["status"], RUN_STATUSES, "runs.status"),
    reason: asNullableOneOf(row["reason"], RUN_REASONS, "runs.reason"),
    workflow_slug: asString(row["workflow_slug"], "runs.workflow_slug"),
    workflow_version: asString(row["workflow_version"], "runs.workflow_version"),
    workflow_hash: asString(row["workflow_hash"], "runs.workflow_hash"),
    stage_count: asInteger(row["stage_count"], "runs.stage_count"),
    limits: {
      step_attempts: asInteger(row["step_attempts"], "runs.step_attempts"),
      infra_attempts: asInteger(row["infra_attempts"], "runs.infra_attempts"),
      max_plan_steps: asInteger(row["max_plan_steps"], "runs.max_plan_steps"),
      max_replans: asInteger(row["max_replans"], "runs.max_replans"),
      step_timeout_minutes: asInteger(row["step_timeout_minutes"], "runs.step_timeout_minutes"),
    },
    replans_used: asInteger(row["replans_used"], "runs.replans_used"),
    resumed_from_run_id: asNullableString(row["resumed_from_run_id"], "runs.resumed_from_run_id"),
    worker_id: asNullableString(row["worker_id"], "runs.worker_id"),
    hold_expires_at: asNullableDate(row["hold_expires_at"], "runs.hold_expires_at"),
    started_at: asDate(row["started_at"], "runs.started_at"),
    finished_at: asNullableDate(row["finished_at"], "runs.finished_at"),
  };
}

export function decodeStage(row: DbRow): StageRecord {
  return {
    run_id: asString(row["run_id"], "stages.run_id"),
    stage_index: asInteger(row["stage_index"], "stages.stage_index"),
    stage_id: asString(row["stage_id"], "stages.stage_id"),
    status: asOneOf(row["status"], STAGE_STATUSES, "stages.status"),
    result_md: asNullableString(row["result_md"], "stages.result_md"),
    opened_at: asDate(row["opened_at"], "stages.opened_at"),
    closed_at: asNullableDate(row["closed_at"], "stages.closed_at"),
  };
}

export function decodeStep(row: DbRow): StepRecord {
  return {
    run_id: asString(row["run_id"], "steps.run_id"),
    step_id: asString(row["step_id"], "steps.step_id"),
    stage_index: asInteger(row["stage_index"], "steps.stage_index"),
    local_id: asString(row["local_id"], "steps.local_id"),
    ordinal: asInteger(row["ordinal"], "steps.ordinal"),
    type: asOneOf(row["type"], STEP_TYPES, "steps.type"),
    source: asOneOf(row["source"], STEP_SOURCES, "steps.source"),
    instruction_step_id: asNullableString(row["instruction_step_id"], "steps.instruction_step_id"),
    depends_on: asStringArray(row["depends_on"], "steps.depends_on"),
    actions: asStringArray(row["actions"], "steps.actions"),
    content: asNullableString(row["content"], "steps.content"),
    status: asOneOf(row["status"], STEP_STATUSES, "steps.status"),
    failed_attempts: asInteger(row["failed_attempts"], "steps.failed_attempts"),
    infra_failures: asInteger(row["infra_failures"], "steps.infra_failures"),
    created_at: asDate(row["created_at"], "steps.created_at"),
    updated_at: asDate(row["updated_at"], "steps.updated_at"),
  };
}

function decodeUsage(value: unknown): UsageInput | null {
  if (value === null || value === undefined) return null;
  const record = asRecord(value, "attempts.usage");
  return {
    provider: asString(record["provider"], "attempts.usage.provider"),
    model: asNullableString(record["model"], "attempts.usage.model"),
    input_tokens: asInteger(record["input_tokens"], "attempts.usage.input_tokens"),
    output_tokens: asInteger(record["output_tokens"], "attempts.usage.output_tokens"),
    cached_tokens: asInteger(record["cached_tokens"], "attempts.usage.cached_tokens"),
    ...optionalUsageFields(record, "attempts.usage."),
  };
}

export function decodeAttempt(row: DbRow): AttemptRecord {
  return {
    attempt_id: asString(row["attempt_id"], "attempts.attempt_id"),
    run_id: asString(row["run_id"], "attempts.run_id"),
    step_id: asString(row["step_id"], "attempts.step_id"),
    worker_id: asNullableString(row["worker_id"], "attempts.worker_id"),
    worker_name: asString(row["worker_name"], "attempts.worker_name"),
    worker_version: asString(row["worker_version"], "attempts.worker_version"),
    workflow_version: asNullableString(row["workflow_version"], "attempts.workflow_version"),
    status: asOneOf(row["status"], ATTEMPT_STATUSES, "attempts.status"),
    lease_expires_at: asDate(row["lease_expires_at"], "attempts.lease_expires_at"),
    lease_passed: asBoolean(row["lease_passed"], "attempts.lease_passed"),
    input_refs: asStringArray(row["input_refs"], "attempts.input_refs"),
    failure_cause: asNullableOneOf(row["failure_cause"], FAILURE_CAUSES, "attempts.failure_cause"),
    failure_detail: asNullableString(row["failure_detail"], "attempts.failure_detail"),
    released_by: asNullableOneOf(row["released_by"], RELEASERS, "attempts.released_by"),
    release_reason: asNullableString(row["release_reason"], "attempts.release_reason"),
    usage: decodeUsage(row["usage"]),
    result_md: asNullableString(row["result_md"], "attempts.result_md"),
    request_hash: asNullableString(row["request_hash"], "attempts.request_hash"),
    response: row["response"] ?? null,
    started_at: asDate(row["started_at"], "attempts.started_at"),
    finished_at: asNullableDate(row["finished_at"], "attempts.finished_at"),
  };
}

export function decodeQuestion(row: DbRow): QuestionRecord {
  return {
    task_id: asString(row["task_id"], "questions.task_id"),
    number: asInteger(row["number"], "questions.number"),
    run_id: asString(row["run_id"], "questions.run_id"),
    step_id: asString(row["step_id"], "questions.step_id"),
    body: asString(row["body"], "questions.body"),
    opened_at: asDate(row["opened_at"], "questions.opened_at"),
    answer: asNullableString(row["answer"], "questions.answer"),
    closed_at: asNullableDate(row["closed_at"], "questions.closed_at"),
  };
}
