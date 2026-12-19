// Request decoders: validate against the contract schema, then project into typed inputs without casts.
import type {
  AnswerInput,
  ClaimInput,
  CompletionInput,
  NodeInput,
  ReleaseInput,
  ResumeInput,
  SettingsUpdateInput,
  TaskCreateInput,
  TaskUpdateInput,
  UsageInput,
  WorkerReleaseInput,
} from "../../domain/requests.ts";
import { FAILURE_CAUSES, OUTCOMES, PRIORITIES, TASK_SIZES, WORKER_MODES } from "../../domain/vocabulary.ts";
import {
  asArray,
  asBoolean,
  asInteger,
  asNullableOneOf,
  asNullableString,
  asOneOf,
  asRecord,
  asString,
  asStringArray,
  type UnknownRecord,
} from "../../lib/decode.ts";
import { optionalUsageFields } from "../../domain/usage.ts";
import { validateContract } from "./validate.ts";

function body(name: string, value: unknown): UnknownRecord {
  validateContract(name, value);
  return asRecord(value, "body");
}

export function decodeTaskCreate(value: unknown): TaskCreateInput {
  const record = body("request_createTask", value);
  return {
    content: asString(record["content"], "content"),
    workflow: asString(record["workflow"], "workflow"),
    priority: record["priority"] === undefined ? "medium" : asOneOf(record["priority"], PRIORITIES, "priority"),
    depends_on: record["depends_on"] === undefined || record["depends_on"] === null ? null : asStringArray(record["depends_on"], "depends_on"),
    size: record["size"] === undefined ? null : asNullableOneOf(record["size"], TASK_SIZES, "size"),
  };
}

export function decodeTaskUpdate(value: unknown): TaskUpdateInput {
  const record = body("request_updateTask", value);
  const input: TaskUpdateInput = {};
  if (record["content"] !== undefined) input.content = asString(record["content"], "content");
  if (record["priority"] !== undefined) input.priority = asOneOf(record["priority"], PRIORITIES, "priority");
  if (record["workflow"] !== undefined) input.workflow = asString(record["workflow"], "workflow");
  if (record["depends_on"] !== undefined) {
    input.depends_on = record["depends_on"] === null ? [] : asStringArray(record["depends_on"], "depends_on");
  }
  if (record["size"] !== undefined) input.size = asNullableOneOf(record["size"], TASK_SIZES, "size");
  return input;
}

export function decodeAnswers(value: unknown): AnswerInput[] {
  const record = body("request_answerQuestions", value);
  return asArray(record["answers"], "answers").map((item, index) => {
    const answer = asRecord(item, `answers[${index}]`);
    return { question: asInteger(answer["question"], "question"), text: asString(answer["text"], "text") };
  });
}

export function decodeSettingsUpdate(value: unknown): SettingsUpdateInput {
  const record = body("request_updateSettings", value);
  return {
    version: asInteger(record["version"], "version"),
    step_attempts: asInteger(record["step_attempts"], "step_attempts"),
    infra_attempts: record["infra_attempts"] === undefined ? null : asInteger(record["infra_attempts"], "infra_attempts"),
    max_plan_steps: asInteger(record["max_plan_steps"], "max_plan_steps"),
    max_replans: asInteger(record["max_replans"], "max_replans"),
    step_timeout_minutes: asInteger(record["step_timeout_minutes"], "step_timeout_minutes"),
    notify_webhook_url: asNullableString(record["notify_webhook_url"], "notify_webhook_url"),
  };
}

export function decodeClaim(value: unknown): ClaimInput {
  const record = body("request_claimWork", value);
  return { mode: asOneOf(record["mode"], WORKER_MODES, "mode") };
}

/** Body of POST /run-statuses: the run ids the worker asks about (NG10). */
export function decodeRunStatuses(value: unknown): string[] {
  return asStringArray(body("request_getRunStatuses", value)["run_ids"], "run_ids");
}

/** Body of POST /attempts/{id}/release: the worker's reason (NG4) and, since API 3.5, whether it keeps the hold. */
export function decodeWorkerRelease(value: unknown): WorkerReleaseInput {
  const record = body("request_releaseAttempt", value);
  return { reason: asString(record["reason"], "reason"), keep_hold: record["keep_hold"] === undefined ? false : asBoolean(record["keep_hold"], "keep_hold") };
}

/** Body of POST /runs/{id}/resume (API 3.5). An absent body is an empty object. */
export function decodeResume(value: unknown): ResumeInput {
  const record = body("request_resumeRun", value);
  return { from_stage: record["from_stage"] === undefined ? null : asString(record["from_stage"], "from_stage") };
}

/** Body of POST /runs/{id}/release: an optional reason (NG4). An absent body is an empty object. */
export function decodeUserRelease(value: unknown): ReleaseInput {
  const record = body("request_releaseRun", value);
  return { reason: record["reason"] === undefined ? null : asString(record["reason"], "reason") };
}

function decodeNode(value: unknown, index: number): NodeInput {
  const node = asRecord(value, `nodes[${index}]`);
  return {
    id: asString(node["id"], "id"),
    content: asString(node["content"], "content"),
    depends_on: node["depends_on"] === undefined ? [] : asStringArray(node["depends_on"], "depends_on"),
    actions: node["actions"] === undefined ? [] : asStringArray(node["actions"], "actions"),
  };
}

function decodeUsage(value: unknown): UsageInput | null {
  if (value === undefined) return null;
  const usage = asRecord(value, "usage");
  return {
    provider: asString(usage["provider"], "provider"),
    model: asNullableString(usage["model"], "model"),
    input_tokens: asInteger(usage["input_tokens"], "input_tokens"),
    output_tokens: asInteger(usage["output_tokens"], "output_tokens"),
    cached_tokens: asInteger(usage["cached_tokens"], "cached_tokens"),
    ...optionalUsageFields(usage, ""),
  };
}

export function decodeCompletion(value: unknown): CompletionInput {
  const record = body("request_completeAttempt", value);
  const failure = record["failure"] === undefined ? null : asRecord(record["failure"], "failure");
  return {
    outcome: asOneOf(record["outcome"], OUTCOMES, "outcome"),
    failure:
      failure === null ? null : { cause: asOneOf(failure["cause"], FAILURE_CAUSES, "failure.cause"), detail: asString(failure["detail"], "failure.detail") },
    nodes: record["nodes"] === undefined ? null : asArray(record["nodes"], "nodes").map(decodeNode),
    stage_result: record["stage_result"] === undefined ? null : asOneOf(record["stage_result"], ["PASS", "NO_OP"] as const, "stage_result"),
    finish_run: record["finish_run"] === undefined ? false : asBoolean(record["finish_run"], "finish_run"),
    usage: decodeUsage(record["usage"]),
    workflow_version: asString(record["workflow_version"], "workflow_version"),
    result_md: asString(record["result_md"], "result_md"),
  };
}
