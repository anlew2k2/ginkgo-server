// Run detail bodies of the contract (RunDetail, Stage, Step, Attempt), with the API 3.4 derived fields.
import type { AttemptRecord, QuestionRecord, RunRecord, StageRecord, StepRecord } from "../domain/entities.ts";
import type { UsageInput } from "../domain/requests.ts";
import { stageResultKind, type GraphDerivations, type ResultKind } from "../domain/runGraph.ts";
import type { AttemptStatus, FailureCause, ReleasedBy, StageStatus, StepSource, StepStatus, StepType } from "../domain/vocabulary.ts";
import type { RunRevision, Watermark } from "../repositories/revision.ts";
import { questionView, runBody, type QuestionView, type RunBody } from "./views.ts";

export interface StepBody {
  step_id: string;
  type: StepType;
  source: StepSource;
  status: StepStatus;
  depends_on: string[];
  actions: string[];
  failed_attempts: number;
  infra_failures: number;
  ordinal: number;
  instruction_step_id: string | null;
  origin_step_id: string | null;
  created_at: string;
  updated_at: string;
  result_attempt_id: string | null;
}

export interface StageBody {
  stage_id: string;
  index: number;
  status: StageStatus;
  steps: StepBody[];
  opened_at: string;
  closed_at: string | null;
  result_kind: ResultKind;
}

export interface AttemptBody {
  attempt_id: string;
  step_id: string;
  worker_name: string;
  worker_version: string;
  workflow_version: string | null;
  status: AttemptStatus;
  failure: { cause: FailureCause; detail: string } | null;
  usage: UsageInput | null;
  started_at: string;
  finished_at: string | null;
  number: number;
  released_by: ReleasedBy | null;
  release_reason: string | null;
}

export interface RunDetailBody extends RunBody {
  /** The stage whose synthesis ended the run early with `finish_run`; null otherwise. */
  finished_early_at_stage: string | null;
  stages: StageBody[];
  attempts: AttemptBody[];
  open_questions: QuestionView[];
  as_of: string;
  watermark: Watermark;
}

export function stepBody(step: StepRecord, derived: GraphDerivations): StepBody {
  return {
    step_id: step.step_id,
    type: step.type,
    source: step.source,
    status: step.status,
    depends_on: [...step.depends_on],
    actions: [...step.actions],
    failed_attempts: step.failed_attempts,
    infra_failures: step.infra_failures,
    ordinal: step.ordinal,
    instruction_step_id: step.instruction_step_id,
    origin_step_id: derived.origins.get(step.step_id) ?? null,
    created_at: step.created_at.toISOString(),
    updated_at: step.updated_at.toISOString(),
    result_attempt_id: derived.results.get(step.step_id) ?? null,
  };
}

export function attemptBody(attempt: AttemptRecord, derived: GraphDerivations): AttemptBody {
  const number = derived.numbers.get(attempt.attempt_id);
  if (number === undefined) throw new Error(`attempt ${attempt.attempt_id} has no number`);
  return {
    attempt_id: attempt.attempt_id,
    step_id: attempt.step_id,
    worker_name: attempt.worker_name,
    worker_version: attempt.worker_version,
    workflow_version: attempt.workflow_version,
    status: attempt.status,
    failure: attempt.failure_cause === null ? null : { cause: attempt.failure_cause, detail: attempt.failure_detail ?? "" },
    usage: attempt.usage,
    started_at: attempt.started_at.toISOString(),
    finished_at: attempt.finished_at?.toISOString() ?? null,
    number,
    released_by: attempt.released_by,
    release_reason: attempt.release_reason,
  };
}

export interface RunGraph {
  stages: readonly StageRecord[];
  steps: readonly StepRecord[];
  attempts: readonly AttemptRecord[];
  openQuestions: readonly QuestionRecord[];
  revision: RunRevision;
  /** Derived fields, computed in SQL at full timestamp precision (repositories/graphDerivations.ts). */
  derived: GraphDerivations;
}

export function runDetailBody(run: RunRecord, workerName: string | null, graph: RunGraph): RunDetailBody {
  const { stages, steps, attempts, derived } = graph;
  // A DONE run that opened fewer stages than its workflow has was finished early by its last stage's synthesis.
  const earlyStage = run.status === "DONE" && stages.length < run.stage_count ? (stages.at(-1)?.stage_id ?? null) : null;
  return {
    ...runBody(run, workerName),
    finished_early_at_stage: earlyStage,
    stages: stages.map((stage) => ({
      stage_id: stage.stage_id,
      index: stage.stage_index,
      status: stage.status,
      steps: steps.filter((step) => step.stage_index === stage.stage_index).map((step) => stepBody(step, derived)),
      opened_at: stage.opened_at.toISOString(),
      closed_at: stage.closed_at?.toISOString() ?? null,
      result_kind: stageResultKind(stage),
    })),
    attempts: attempts.map((attempt) => attemptBody(attempt, derived)),
    open_questions: graph.openQuestions.map((question) => questionView(question)),
    as_of: graph.revision.as_of.toISOString(),
    watermark: { ...graph.revision.watermark },
  };
}
