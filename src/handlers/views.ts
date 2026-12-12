// Response bodies of the contract (docs/openapi.yaml components.schemas), built from records.
import type { AttemptRecord, QuestionRecord, RunRecord, RunWorkspaceRecord, SettingsRecord, StageRecord, StepRecord } from "../domain/entities.ts";
import type { LimitsInput, UsageInput } from "../domain/requests.ts";
import type {
  AttemptKind,
  AttemptStatus,
  FailureCause,
  MergeStateName,
  Priority,
  ReasonCode,
  RunReason,
  RunStatus,
  StageStatus,
  StepSource,
  StepStatus,
  StepType,
  TaskStatus,
} from "../domain/vocabulary.ts";
import type { TaskView } from "../repositories/tasks.ts";

export interface QuestionView {
  number: number;
  step_id: string;
  body: string;
  opened_at: string;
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
  created_at: string;
  updated_at: string;
}

export interface RunWorkspaceView {
  repository: string;
  base_branch: string;
  base_commit: string;
  integration_branch: string;
  integration_head: string;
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
  workspaces: RunWorkspaceView[];
  started_at: string;
  finished_at: string | null;
}

export interface StepBody {
  step_id: string;
  type: StepType;
  source: StepSource;
  status: StepStatus;
  depends_on: string[];
  writes_code: boolean;
  repository: string | null;
  actions: string[];
  merge_state: MergeStateName;
  failed_attempts: number;
  head_commit: string | null;
}

export interface StageBody {
  stage_id: string;
  index: number;
  status: StageStatus;
  steps: StepBody[];
}

export interface AttemptBody {
  attempt_id: string;
  kind: AttemptKind;
  step_id: string | null;
  worker_name: string;
  worker_version: string;
  workflow_version: string | null;
  status: AttemptStatus;
  failure: { cause: FailureCause; detail: string } | null;
  usage: UsageInput | null;
  started_at: string;
  finished_at: string | null;
}

export interface RunDetailBody extends RunBody {
  stages: StageBody[];
  attempts: AttemptBody[];
  open_questions: QuestionView[];
}

export interface SettingsBody extends LimitsInput {
  version: number;
  notify_webhook_url: string | null;
}

export function questionView(question: QuestionRecord): QuestionView {
  return { number: question.number, step_id: question.step_id, body: question.body, opened_at: question.opened_at.toISOString() };
}

/** Task reason (protocol §3): the run reason, else WAITING_FOR_ANSWER, else NO_ELIGIBLE_WORKER. */
export function taskReason(view: TaskView): ReasonCode | null {
  if (view.run_reason !== null) return view.run_reason;
  if (view.run_status === "WAITING_FOR_HITL") return "WAITING_FOR_ANSWER";
  if (view.no_eligible_worker) return "NO_ELIGIBLE_WORKER";
  return null;
}

export function taskBody(view: TaskView, openQuestions: readonly QuestionRecord[]): TaskBody {
  return {
    task_id: view.task.task_id,
    content: view.task.content,
    priority: view.task.priority,
    workflow: view.task.workflow_slug,
    status: view.status,
    reason: taskReason(view),
    open_questions: openQuestions.map(questionView),
    latest_run_id: view.latest_run_id,
    created_at: view.task.created_at.toISOString(),
    updated_at: view.task.updated_at.toISOString(),
  };
}

/** The contract's `RunWorkspace`; callers pass the rows in `position` order. */
export function workspaceView(workspace: RunWorkspaceRecord): RunWorkspaceView {
  return {
    repository: workspace.repository,
    base_branch: workspace.base_branch,
    base_commit: workspace.base_commit,
    integration_branch: workspace.integration_branch,
    integration_head: workspace.integration_head,
  };
}

export function runBody(run: RunRecord, workspaces: readonly RunWorkspaceRecord[]): RunBody {
  return {
    run_id: run.run_id,
    task_id: run.task_id,
    status: run.status,
    reason: run.reason,
    workflow_slug: run.workflow_slug,
    workflow_version: run.workflow_version,
    workflow_hash: run.workflow_hash,
    limits: { ...run.limits },
    workspaces: workspaces.map(workspaceView),
    started_at: run.started_at.toISOString(),
    finished_at: run.finished_at?.toISOString() ?? null,
  };
}

export function stepBody(step: StepRecord): StepBody {
  return {
    step_id: step.step_id,
    type: step.type,
    source: step.source,
    status: step.status,
    depends_on: [...step.depends_on],
    writes_code: step.writes_code,
    repository: step.repository,
    actions: [...step.actions],
    merge_state: step.merge_state,
    failed_attempts: step.failed_attempts,
    head_commit: step.head_commit,
  };
}

export function attemptBody(attempt: AttemptRecord): AttemptBody {
  return {
    attempt_id: attempt.attempt_id,
    kind: attempt.kind,
    step_id: attempt.step_id,
    worker_name: attempt.worker_name,
    worker_version: attempt.worker_version,
    workflow_version: attempt.workflow_version,
    status: attempt.status,
    failure: attempt.failure_cause === null ? null : { cause: attempt.failure_cause, detail: attempt.failure_detail ?? "" },
    usage: attempt.usage,
    started_at: attempt.started_at.toISOString(),
    finished_at: attempt.finished_at?.toISOString() ?? null,
  };
}

export function runDetailBody(
  run: RunRecord,
  workspaces: readonly RunWorkspaceRecord[],
  stages: readonly StageRecord[],
  steps: readonly StepRecord[],
  attempts: readonly AttemptRecord[],
  openQuestions: readonly QuestionRecord[],
): RunDetailBody {
  return {
    ...runBody(run, workspaces),
    stages: stages.map((stage) => ({
      stage_id: stage.stage_id,
      index: stage.stage_index,
      status: stage.status,
      steps: steps.filter((step) => step.stage_index === stage.stage_index).map(stepBody),
    })),
    attempts: attempts.map(attemptBody),
    open_questions: openQuestions.map(questionView),
  };
}

export function settingsBody(settings: SettingsRecord): SettingsBody {
  return {
    version: settings.version,
    step_attempts: settings.step_attempts,
    max_plan_steps: settings.max_plan_steps,
    max_replans: settings.max_replans,
    step_timeout_minutes: settings.step_timeout_minutes,
    notify_webhook_url: settings.notify_webhook_url,
  };
}
