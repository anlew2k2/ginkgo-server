// Stages and steps of a run.
import type { StageRecord, StepRecord } from "../domain/entities.ts";
import type { StageStatus, StepSource, StepStatus, StepType } from "../domain/vocabulary.ts";
import type { Db, DbRow } from "./db.ts";
import { decodeStage, decodeStep } from "./rows.ts";

export async function insertStage(db: Db, runId: string, stageIndex: number, stageId: string): Promise<void> {
  await db`insert into stages (run_id, stage_index, stage_id, status) values (${runId}, ${stageIndex}, ${stageId}, 'RUNNING')`;
}

/**
 * API 3.5 resume (R-8): copies the stages of `fromRunId` with index below `uptoIndex` into `toRunId`, with their
 * status, stored result and original times. Only PASS and NO_OP stages are ever below the resume point.
 */
export async function carryStages(db: Db, fromRunId: string, toRunId: string, uptoIndex: number): Promise<void> {
  await db`insert into stages (run_id, stage_index, stage_id, status, result_md, opened_at, closed_at)
    select ${toRunId}, stage_index, stage_id, status, result_md, opened_at, closed_at from stages
    where run_id = ${fromRunId} and stage_index < ${uptoIndex} and status in ('PASS', 'NO_OP')
    order by stage_index`;
}

/** The number of stage rows of a run: the index of the next stage to open (stages open in order). */
export async function countStages(db: Db, runId: string): Promise<number> {
  const rows = await db<DbRow[]>`select count(*)::int as count from stages where run_id = ${runId}`;
  const value = rows[0]?.["count"];
  if (typeof value !== "number") throw new Error(`stage count of run ${runId} is missing`);
  return value;
}

export async function listStages(db: Db, runId: string): Promise<StageRecord[]> {
  const rows = await db<DbRow[]>`select * from stages where run_id = ${runId} order by stage_index`;
  return rows.map(decodeStage);
}

export async function closeStage(db: Db, runId: string, stageIndex: number, status: StageStatus, resultMd: string | null): Promise<void> {
  await db`update stages set status = ${status}, result_md = ${resultMd}, closed_at = clock_timestamp()
    where run_id = ${runId} and stage_index = ${stageIndex}`;
}

/** Moves the RUNNING stage of a run that stops to `status`; `resultMd` (a BLOCKED report, NG11) becomes its result. */
export async function stopRunningStage(db: Db, runId: string, status: StageStatus, resultMd: string | null = null): Promise<void> {
  await db`update stages set status = ${status}, result_md = coalesce(${resultMd}, result_md), closed_at = clock_timestamp()
    where run_id = ${runId} and status = 'RUNNING'`;
}

export interface NewStep {
  step_id: string;
  stage_index: number;
  local_id: string;
  ordinal: number;
  type: StepType;
  source: StepSource;
  instruction_step_id: string | null;
  depends_on: string[];
  actions: string[];
  content: string | null;
}

export async function insertSteps(db: Db, runId: string, steps: readonly NewStep[]): Promise<void> {
  for (const step of steps) {
    await db`insert into steps (run_id, step_id, stage_index, local_id, ordinal, type, source, instruction_step_id, depends_on,
        actions, content, status)
      values (${runId}, ${step.step_id}, ${step.stage_index}, ${step.local_id}, ${step.ordinal}, ${step.type}, ${step.source},
        ${step.instruction_step_id}, ${step.depends_on}::text[], ${step.actions}::text[], ${step.content}, 'PENDING')`;
  }
}

export async function listSteps(db: Db, runId: string): Promise<StepRecord[]> {
  const rows = await db<DbRow[]>`select * from steps where run_id = ${runId} order by ordinal`;
  return rows.map(decodeStep);
}

export async function findStep(db: Db, runId: string, stepId: string): Promise<StepRecord | null> {
  const rows = await db<DbRow[]>`select * from steps where run_id = ${runId} and step_id = ${stepId}`;
  const row = rows[0];
  return row === undefined ? null : decodeStep(row);
}

export async function setStepStatus(db: Db, runId: string, stepIds: readonly string[], status: StepStatus): Promise<void> {
  if (stepIds.length === 0) return;
  await db`update steps set status = ${status}, updated_at = clock_timestamp()
    where run_id = ${runId} and step_id = any(${[...stepIds]}::text[])`;
}

export async function incrementFailedAttempts(db: Db, runId: string, stepId: string): Promise<number> {
  const rows = await db<DbRow[]>`update steps set failed_attempts = failed_attempts + 1, updated_at = clock_timestamp()
    where run_id = ${runId} and step_id = ${stepId} returning failed_attempts`;
  const value = rows[0]?.["failed_attempts"];
  if (typeof value !== "number") throw new Error(`step ${stepId} has no failure counter`);
  return value;
}

/** API 3.5: counts an infrastructure failure (PROVIDER, HARNESS, lapsed lease) and returns the new count. */
export async function incrementInfraFailures(db: Db, runId: string, stepId: string): Promise<number> {
  const rows = await db<DbRow[]>`update steps set infra_failures = infra_failures + 1, updated_at = clock_timestamp()
    where run_id = ${runId} and step_id = ${stepId} returning infra_failures`;
  const value = rows[0]?.["infra_failures"];
  if (typeof value !== "number") throw new Error(`step ${stepId} has no infrastructure failure counter`);
  return value;
}

/** Cancels every step that is not finished; `keepRunning` leaves RUNNING steps alone (cancel, O3). */
export async function cancelOpenSteps(db: Db, runId: string, keepRunning: boolean): Promise<void> {
  await db`update steps set status = 'CANCELLED', updated_at = clock_timestamp()
    where run_id = ${runId} and status not in ('DONE', 'NO_OP', 'FAILED', 'CANCELLED')
      and (not ${keepRunning}::boolean or status <> 'RUNNING')`;
}

/**
 * `result_md` of the step's result attempt (protocol §10): the DONE or NO_OP attempt with the latest finished_at, then
 * started_at, then the smaller attempt_id, compared in SQL at full precision; the same order as `result_attempt_id`.
 */
export async function stepResult(db: Db, runId: string, stepId: string): Promise<string | null> {
  const rows = await db<DbRow[]>`select result_md from attempts
    where run_id = ${runId} and step_id = ${stepId} and status in ('DONE', 'NO_OP')
    order by finished_at desc, started_at desc, attempt_id limit 1`;
  const value = rows[0]?.["result_md"];
  return typeof value === "string" ? value : null;
}
