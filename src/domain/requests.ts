// Decoded request bodies shared by the REST and MCP transports and the handlers.
import type { FailureCause, Outcome, Priority, TaskSize, WorkerMode } from "./vocabulary.ts";

export interface TaskCreateInput {
  content: string;
  workflow: string;
  priority: Priority;
  /** Null or empty means no dependencies. */
  depends_on: string[] | null;
  size: TaskSize | null;
}

export interface TaskUpdateInput {
  content?: string;
  priority?: Priority;
  workflow?: string;
  depends_on?: string[];
  size?: TaskSize | null;
}

export interface AnswerInput {
  question: number;
  text: string;
}

export interface LimitsInput {
  step_attempts: number;
  /** API 3.5: counted infrastructure failures (PROVIDER, HARNESS, lapsed lease) allowed per step. */
  infra_attempts: number;
  max_plan_steps: number;
  max_replans: number;
  step_timeout_minutes: number;
}

export interface SettingsUpdateInput extends Omit<LimitsInput, "infra_attempts"> {
  /** Optional in the request (API 3.5): absent keeps the stored value. */
  infra_attempts: number | null;
  version: number;
  notify_webhook_url: string | null;
}

export interface ClaimInput {
  mode: WorkerMode;
}

export interface NodeInput {
  id: string;
  content: string;
  depends_on: string[];
  actions: string[];
}

export interface UsageInput {
  provider: string;
  model: string | null;
  input_tokens: number;
  output_tokens: number;
  cached_tokens: number;
  /** Optional since API 3.3; totals over every provider invocation of the attempt. */
  cache_write_tokens?: number;
  cost_usd?: number;
  invocations?: number;
}

export interface CompletionInput {
  outcome: Outcome;
  failure: { cause: FailureCause; detail: string } | null;
  nodes: NodeInput[] | null;
  stage_result: "PASS" | "NO_OP" | null;
  /** A synthesis DONE with `stage_result` ends the run after this stage: no later stage opens (W3). */
  finish_run: boolean;
  usage: UsageInput | null;
  workflow_version: string;
  result_md: string;
}

/** Body of a release (NG4): the worker's reason is required, the user's optional. */
export interface ReleaseInput {
  reason: string | null;
}

/** Body of a worker release (API 3.5 adds `keep_hold`: the run stays held by this worker until its hold lapses). */
export interface WorkerReleaseInput {
  reason: string;
  keep_hold: boolean;
}

/** Body of POST /runs/{id}/resume (API 3.5): the stage to resume at; null = the first stage that did not close. */
export interface ResumeInput {
  from_stage: string | null;
}

export interface TaskListQuery {
  status: string | null;
  limit: number;
  cursor: string | null;
  /** 1 to 32 task ids (API 3.4); unknown or foreign ids are omitted from the reply. Null: no id filter. */
  taskIds: string[] | null;
  /** Only tasks whose depends_on lists this task. */
  dependsOn: string | null;
  /** RFC 3339 time: only tasks whose updated_at is later. */
  updatedAfter: string | null;
  includeQuestionBodies: boolean;
}
