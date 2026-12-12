// Records as the repositories return them. Timestamps are Date values from database time.
import type { LimitsInput, UsageInput } from "./requests.ts";
import type {
  AttemptKind,
  AttemptStatus,
  FailureCause,
  MergeStateName,
  Priority,
  RunReason,
  RunStatus,
  StageStatus,
  StepSource,
  StepStatus,
  StepType,
} from "./vocabulary.ts";

export interface UserRecord {
  user_id: string;
  name: string;
  token_hash: string;
}

export interface WorkerRecord {
  worker_id: string;
  user_id: string;
  name: string;
  token_hash: string;
}

export interface SettingsRecord extends LimitsInput {
  version: number;
  notify_webhook_url: string | null;
}

export interface TaskRecord {
  task_id: string;
  user_id: string;
  content: string;
  priority: Priority;
  workflow_slug: string;
  created_at: Date;
  updated_at: Date;
}

export interface WorkspaceRecord {
  repository: string;
  base_branch: string;
  base_commit: string;
  integration_branch: string;
}

/** The latest integration-branch intent of a run without workspaces: the whole set (G1, MR3). */
export interface IntentRecord {
  step_id: string;
  recorded_at: string;
  workspaces: WorkspaceRecord[];
}

export interface PendingMergeRecord {
  step_id: string;
  head: string;
  base: string;
}

/** One repository of a run (MR1, MR10), a `run_workspaces` row. */
export interface RunWorkspaceRecord extends WorkspaceRecord {
  position: number;
  integration_head: string;
  pending_merge: PendingMergeRecord | null;
  delivered_commit: string | null;
}

export interface BranchRecord {
  repository: string;
  branch: string;
  commit: string;
}

export interface RunRecord {
  run_id: string;
  task_id: string;
  status: RunStatus;
  reason: RunReason | null;
  workflow_slug: string;
  workflow_version: string;
  workflow_hash: string;
  stage_count: number;
  limits: LimitsInput;
  replans_used: number;
  merge_failures: number;
  intent: IntentRecord | null;
  started_at: Date;
  finished_at: Date | null;
}

export interface StageRecord {
  run_id: string;
  stage_index: number;
  stage_id: string;
  status: StageStatus;
  result_md: string | null;
}

export interface StepRecord {
  run_id: string;
  step_id: string;
  stage_index: number;
  local_id: string;
  ordinal: number;
  type: StepType;
  source: StepSource;
  instruction_step_id: string | null;
  depends_on: string[];
  writes_code: boolean;
  /** The repository a code-writing step changes (MR4). */
  repository: string | null;
  actions: string[];
  content: string | null;
  status: StepStatus;
  failed_attempts: number;
  start_commit: string | null;
  head_commit: string | null;
  branch: string | null;
  merge_state: MergeStateName;
  merge_queued_at: Date | null;
  resolves_step_id: string | null;
}

export interface AttemptRecord {
  attempt_id: string;
  run_id: string;
  kind: AttemptKind;
  step_id: string | null;
  worker_id: string | null;
  worker_name: string;
  worker_version: string;
  workflow_version: string | null;
  status: AttemptStatus;
  lease_expires_at: Date;
  /** True when the lease had passed at the time the row was read (database time). */
  lease_passed: boolean;
  input_refs: string[];
  failure_cause: FailureCause | null;
  failure_detail: string | null;
  usage: UsageInput | null;
  result_md: string | null;
  request_hash: string | null;
  response: unknown;
  started_at: Date;
  finished_at: Date | null;
}

export interface QuestionRecord {
  task_id: string;
  number: number;
  run_id: string;
  step_id: string;
  body: string;
  opened_at: Date;
  answer: string | null;
  closed_at: Date | null;
}
