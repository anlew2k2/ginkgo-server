// Decoded request bodies shared by the REST and MCP transports and the handlers.
import type { FailureCause, Outcome, Priority, WorkerMode } from "./vocabulary.ts";

export interface TaskCreateInput {
  content: string;
  workflow: string;
  priority: Priority;
}

export interface TaskUpdateInput {
  content?: string;
  priority?: Priority;
  workflow?: string;
}

export interface AnswerInput {
  question: number;
  text: string;
}

export interface LimitsInput {
  step_attempts: number;
  max_plan_steps: number;
  max_replans: number;
  step_timeout_minutes: number;
}

export interface SettingsUpdateInput extends LimitsInput {
  version: number;
  notify_webhook_url: string | null;
}

export interface ClaimInput {
  mode: WorkerMode;
}

export interface WorkspaceInput {
  repository: string;
  base_branch: string;
  base_commit: string;
  integration_branch: string;
}

export interface MergeRefInput {
  step_id: string;
  head: string;
}

export interface PendingMergeInput extends MergeRefInput {
  base: string;
}

export interface NodeInput {
  id: string;
  content: string;
  depends_on: string[];
  writes_code: boolean;
  repository: string | null;
  actions: string[];
}

export interface UsageInput {
  provider: string;
  model: string | null;
  input_tokens: number;
  output_tokens: number;
  cached_tokens: number;
}

export interface BranchDeliveredInput {
  repository: string;
  branch: string;
  commit: string;
}

export interface CompletionInput {
  outcome: Outcome;
  failure: { cause: FailureCause; detail: string } | null;
  nodes: NodeInput[] | null;
  stage_result: "PASS" | "NO_OP" | null;
  workspaces: WorkspaceInput[] | null;
  git: { head_commit: string | null; branches_delivered: BranchDeliveredInput[] | null } | null;
  usage: UsageInput | null;
  workflow_version: string;
  result_md: string;
}

export interface TaskListQuery {
  status: string | null;
  limit: number;
  cursor: string | null;
}
