// Request decoders: validate against the contract schema, then project into typed inputs without casts.
import type {
  AnswerInput,
  BranchDeliveredInput,
  ClaimInput,
  CompletionInput,
  MergeRefInput,
  NodeInput,
  PendingMergeInput,
  SettingsUpdateInput,
  TaskCreateInput,
  TaskUpdateInput,
  UsageInput,
  WorkspaceInput,
} from "../../domain/requests.ts";
import { FAILURE_CAUSES, OUTCOMES, PRIORITIES, WORKER_MODES } from "../../domain/vocabulary.ts";
import { asArray, asBoolean, asInteger, asNullableString, asOneOf, asRecord, asString, asStringArray, type UnknownRecord } from "../../lib/decode.ts";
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
  };
}

export function decodeTaskUpdate(value: unknown): TaskUpdateInput {
  const record = body("request_updateTask", value);
  const input: TaskUpdateInput = {};
  if (record["content"] !== undefined) input.content = asString(record["content"], "content");
  if (record["priority"] !== undefined) input.priority = asOneOf(record["priority"], PRIORITIES, "priority");
  if (record["workflow"] !== undefined) input.workflow = asString(record["workflow"], "workflow");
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

function workspaceFields(record: UnknownRecord): WorkspaceInput {
  return {
    repository: asString(record["repository"], "repository"),
    base_branch: asString(record["base_branch"], "base_branch"),
    base_commit: asString(record["base_commit"], "base_commit"),
    integration_branch: asString(record["integration_branch"], "integration_branch"),
  };
}

function decodeWorkspaceSet(value: unknown, path: string): WorkspaceInput[] {
  return asArray(value, path).map((item, index) => workspaceFields(asRecord(item, `${path}[${index}]`)));
}

/** Body of POST /attempts/{id}/intents: the whole set (MR3). */
export function decodeIntent(value: unknown): WorkspaceInput[] {
  return decodeWorkspaceSet(body("request_recordIntent", value)["workspaces"], "workspaces");
}

export function decodePendingMerge(value: unknown): PendingMergeInput {
  const record = body("request_recordPendingMerge", value);
  return { step_id: asString(record["step_id"], "step_id"), head: asString(record["head"], "head"), base: asString(record["base"], "base") };
}

export function decodeMergeRef(name: "request_recordMerged" | "request_adoptMerge", value: unknown): MergeRefInput {
  const record = body(name, value);
  return { step_id: asString(record["step_id"], "step_id"), head: asString(record["head"], "head") };
}

export function decodeConflict(value: unknown): { step_id: string } {
  const record = body("request_recordConflict", value);
  return { step_id: asString(record["step_id"], "step_id") };
}

function decodeNode(value: unknown, index: number): NodeInput {
  const node = asRecord(value, `nodes[${index}]`);
  return {
    id: asString(node["id"], "id"),
    content: asString(node["content"], "content"),
    depends_on: node["depends_on"] === undefined ? [] : asStringArray(node["depends_on"], "depends_on"),
    writes_code: node["writes_code"] === undefined ? false : asBoolean(node["writes_code"], "writes_code"),
    repository: node["repository"] === undefined ? null : asString(node["repository"], "repository"),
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
  };
}

function decodeBranches(value: unknown): BranchDeliveredInput[] | null {
  if (value === undefined) return null;
  return asArray(value, "git.branches_delivered").map((item, index) => {
    const branch = asRecord(item, `git.branches_delivered[${index}]`);
    return {
      repository: asString(branch["repository"], "repository"),
      branch: asString(branch["branch"], "branch"),
      commit: asString(branch["commit"], "commit"),
    };
  });
}

export function decodeCompletion(value: unknown): CompletionInput {
  const record = body("request_completeAttempt", value);
  const failure = record["failure"] === undefined ? null : asRecord(record["failure"], "failure");
  const git = record["git"] === undefined ? null : asRecord(record["git"], "git");
  return {
    outcome: asOneOf(record["outcome"], OUTCOMES, "outcome"),
    failure:
      failure === null ? null : { cause: asOneOf(failure["cause"], FAILURE_CAUSES, "failure.cause"), detail: asString(failure["detail"], "failure.detail") },
    nodes: record["nodes"] === undefined ? null : asArray(record["nodes"], "nodes").map(decodeNode),
    stage_result: record["stage_result"] === undefined ? null : asOneOf(record["stage_result"], ["PASS", "NO_OP"] as const, "stage_result"),
    workspaces: record["workspaces"] === undefined ? null : decodeWorkspaceSet(record["workspaces"], "workspaces"),
    git:
      git === null
        ? null
        : {
            head_commit: git["head_commit"] === undefined ? null : asString(git["head_commit"], "git.head_commit"),
            branches_delivered: decodeBranches(git["branches_delivered"]),
          },
    usage: decodeUsage(record["usage"]),
    workflow_version: asString(record["workflow_version"], "workflow_version"),
    result_md: asString(record["result_md"], "result_md"),
  };
}
