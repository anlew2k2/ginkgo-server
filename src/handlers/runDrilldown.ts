// Run drill-down reads (API 3.4, protocol §14): a stage's stored result, one step with its instruction content and
// newest attempts, one attempt with its result, and a cached workflow version. Every read of run data authorizes and
// expires first (A19); the bodies reuse the getRun builders, so the two never drift apart.
import { notFound } from "../domain/errors.ts";
import { stageResultKind, type ResultKind } from "../domain/runGraph.ts";
import type { StageStatus } from "../domain/vocabulary.ts";
import { inReadSnapshot } from "../repositories/db.ts";
import { findAttemptOfUser } from "../repositories/attempts.ts";
import { findStageIdOfIndex, findStageOfRun, findStoredWorkflowVersion, type StoredWorkflowVersion } from "../repositories/drilldown.ts";
import { findStep } from "../repositories/graph.ts";
import { readAttemptNumber, readStepAttempts } from "../repositories/graphDerivations.ts";
import { findRunOfUser } from "../repositories/runs.ts";
import type { HandlerDeps, UserCaller } from "./context.ts";
import { authorizeAttempt, authorizeRun } from "./readAccess.ts";
import { attemptBody, stepBody, type AttemptBody, type StepBody } from "./runViews.ts";

/** Attempts a step view lists: the newest ones, oldest first. */
const STEP_ATTEMPTS_SHOWN = 200;

export interface StageResultBody {
  run_id: string;
  stage_id: string;
  status: StageStatus;
  opened_at: string;
  closed_at: string | null;
  result_kind: ResultKind;
  result_md: string | null;
}

export interface StepDetailBody extends StepBody {
  run_id: string;
  stage_id: string;
  /** Instruction content: the stored text of a PLAN or REPLAN step; null for a DECLARED step. */
  content: string | null;
  attempts: AttemptBody[];
  attempts_total: number;
}

export interface AttemptDetailBody extends AttemptBody {
  run_id: string;
  result_md: string | null;
}

/** GET /runs/{run_id}/stages/{stage_id}/result: the stored result as is, with its result_kind. */
export async function getStageResult(deps: HandlerDeps, user: UserCaller, runId: string, stageId: string): Promise<StageResultBody> {
  const run = await authorizeRun(deps, user, runId);
  const stage = await findStageOfRun(deps.sql, run.run_id, stageId);
  if (stage === null) throw notFound("stage");
  return {
    run_id: run.run_id,
    stage_id: stage.stage_id,
    status: stage.status,
    opened_at: stage.opened_at.toISOString(),
    closed_at: stage.closed_at?.toISOString() ?? null,
    result_kind: stageResultKind(stage),
    result_md: stage.result_md,
  };
}

/**
 * GET /runs/{run_id}/steps/{step_id}: the step, its newest attempts and their total, read in one snapshot. Only the
 * newest attempts are fetched, without result texts; the total, numbers, result attempt and origin come from bounded
 * SQL, so a long history (releases do not consume retries) costs a fixed amount.
 */
export async function getStep(deps: HandlerDeps, user: UserCaller, runId: string, stepId: string): Promise<StepDetailBody> {
  const { run_id: ownRunId } = await authorizeRun(deps, user, runId);
  return inReadSnapshot(deps.sql, async (tx) => {
    if ((await findRunOfUser(tx, ownRunId, user.userId)) === null) throw notFound("run");
    const step = await findStep(tx, ownRunId, stepId);
    if (step === null) throw notFound("step");
    const stageId = await findStageIdOfIndex(tx, ownRunId, step.stage_index);
    if (stageId === null) throw new Error(`step ${stepId} of run ${ownRunId} has no stage ${step.stage_index}`);
    const page = await readStepAttempts(tx, ownRunId, stepId, STEP_ATTEMPTS_SHOWN);
    return {
      ...stepBody(step, page.derived),
      run_id: ownRunId,
      stage_id: stageId,
      content: step.content,
      attempts: page.attempts.map((attempt) => attemptBody(attempt, page.derived)),
      attempts_total: page.total,
    };
  });
}

/**
 * GET /attempts/{attempt_id}: an attempt of the caller's task (never by worker) with its result_md, after expiring its
 * run's lapsed work. Its number is counted in SQL in the same snapshot.
 */
export async function getAttempt(deps: HandlerDeps, user: UserCaller, attemptId: string): Promise<AttemptDetailBody> {
  await authorizeAttempt(deps, user, attemptId);
  return inReadSnapshot(deps.sql, async (tx) => {
    const attempt = await findAttemptOfUser(tx, attemptId, user.userId);
    if (attempt === null) throw notFound("attempt");
    const numbers = new Map([[attempt.attempt_id, await readAttemptNumber(tx, attempt.attempt_id)]]);
    const derived = { origins: new Map<string, string | null>(), results: new Map<string, string>(), numbers };
    return { ...attemptBody(attempt, derived), run_id: attempt.run_id, result_md: attempt.result_md };
  });
}

/**
 * GET /workflows/{slug}/versions/{version}: a cached workflow version as stored. It is not task data, so any
 * authenticated user may read it; an uncached pair answers 404 and the published site is never fetched (A17).
 */
export async function getWorkflowVersion(deps: HandlerDeps, _user: UserCaller, slug: string, version: string): Promise<StoredWorkflowVersion> {
  const stored = await findStoredWorkflowVersion(deps.sql, slug, version);
  if (stored === null) throw notFound("workflow version");
  return stored;
}
