// Row decoders: every repository result passes through one of these before leaving src/repositories/.
import type {
  AttemptRecord,
  IntentRecord,
  PendingMergeRecord,
  QuestionRecord,
  RunRecord,
  RunWorkspaceRecord,
  SettingsRecord,
  StageRecord,
  StepRecord,
  TaskRecord,
  WorkspaceRecord,
} from "../domain/entities.ts";
import type { UsageInput } from "../domain/requests.ts";
import {
  ATTEMPT_KINDS,
  ATTEMPT_STATUSES,
  FAILURE_CAUSES,
  MERGE_STATES,
  PRIORITIES,
  RUN_REASONS,
  RUN_STATUSES,
  STAGE_STATUSES,
  STEP_SOURCES,
  STEP_STATUSES,
  STEP_TYPES,
} from "../domain/vocabulary.ts";
import {
  asArray,
  asBoolean,
  asDate,
  asInteger,
  asNullableDate,
  asNullableOneOf,
  asNullableString,
  asOneOf,
  asRecord,
  asString,
  asStringArray,
  type UnknownRecord,
} from "../lib/decode.ts";
import type { DbRow } from "./db.ts";

export function decodeSettings(row: DbRow): SettingsRecord {
  return {
    version: asInteger(row["version"], "settings.version"),
    step_attempts: asInteger(row["step_attempts"], "settings.step_attempts"),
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
    created_at: asDate(row["created_at"], "tasks.created_at"),
    updated_at: asDate(row["updated_at"], "tasks.updated_at"),
  };
}

function decodeWorkspaceFields(value: UnknownRecord, path: string): WorkspaceRecord {
  return {
    repository: asString(value["repository"], `${path}.repository`),
    base_branch: asString(value["base_branch"], `${path}.base_branch`),
    base_commit: asString(value["base_commit"], `${path}.base_commit`),
    integration_branch: asString(value["integration_branch"], `${path}.integration_branch`),
  };
}

function decodeIntent(value: unknown): IntentRecord | null {
  if (value === null || value === undefined) return null;
  const record = asRecord(value, "runs.intent");
  return {
    step_id: asString(record["step_id"], "runs.intent.step_id"),
    recorded_at: asString(record["recorded_at"], "runs.intent.recorded_at"),
    workspaces: asArray(record["workspaces"], "runs.intent.workspaces").map((item, index) =>
      decodeWorkspaceFields(asRecord(item, `runs.intent.workspaces[${index}]`), `runs.intent.workspaces[${index}]`),
    ),
  };
}

function decodePendingMerge(value: unknown): PendingMergeRecord | null {
  if (value === null || value === undefined) return null;
  const record = asRecord(value, "run_workspaces.pending_merge");
  return {
    step_id: asString(record["step_id"], "run_workspaces.pending_merge.step_id"),
    head: asString(record["head"], "run_workspaces.pending_merge.head"),
    base: asString(record["base"], "run_workspaces.pending_merge.base"),
  };
}

export function decodeRunWorkspace(row: DbRow): RunWorkspaceRecord {
  return {
    ...decodeWorkspaceFields(row, "run_workspaces"),
    position: asInteger(row["position"], "run_workspaces.position"),
    integration_head: asString(row["integration_head"], "run_workspaces.integration_head"),
    pending_merge: decodePendingMerge(row["pending_merge"]),
    delivered_commit: asNullableString(row["delivered_commit"], "run_workspaces.delivered_commit"),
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
      max_plan_steps: asInteger(row["max_plan_steps"], "runs.max_plan_steps"),
      max_replans: asInteger(row["max_replans"], "runs.max_replans"),
      step_timeout_minutes: asInteger(row["step_timeout_minutes"], "runs.step_timeout_minutes"),
    },
    replans_used: asInteger(row["replans_used"], "runs.replans_used"),
    merge_failures: asInteger(row["merge_failures"], "runs.merge_failures"),
    intent: decodeIntent(row["intent"]),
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
    writes_code: asBoolean(row["writes_code"], "steps.writes_code"),
    repository: asNullableString(row["repository"], "steps.repository"),
    actions: asStringArray(row["actions"], "steps.actions"),
    content: asNullableString(row["content"], "steps.content"),
    status: asOneOf(row["status"], STEP_STATUSES, "steps.status"),
    failed_attempts: asInteger(row["failed_attempts"], "steps.failed_attempts"),
    start_commit: asNullableString(row["start_commit"], "steps.start_commit"),
    head_commit: asNullableString(row["head_commit"], "steps.head_commit"),
    branch: asNullableString(row["branch"], "steps.branch"),
    merge_state: asOneOf(row["merge_state"], MERGE_STATES, "steps.merge_state"),
    merge_queued_at: asNullableDate(row["merge_queued_at"], "steps.merge_queued_at"),
    resolves_step_id: asNullableString(row["resolves_step_id"], "steps.resolves_step_id"),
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
  };
}

export function decodeAttempt(row: DbRow): AttemptRecord {
  return {
    attempt_id: asString(row["attempt_id"], "attempts.attempt_id"),
    run_id: asString(row["run_id"], "attempts.run_id"),
    kind: asOneOf(row["kind"], ATTEMPT_KINDS, "attempts.kind"),
    step_id: asNullableString(row["step_id"], "attempts.step_id"),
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
