// Stages and steps of a run.
import type { StageRecord, StepRecord } from "../domain/entities.ts";
import type { StageStatus, StepSource, StepStatus, StepType } from "../domain/vocabulary.ts";
import type { Db, DbRow } from "./db.ts";
import { decodeStage, decodeStep } from "./rows.ts";

export async function insertStage(db: Db, runId: string, stageIndex: number, stageId: string): Promise<void> {
  await db`insert into stages (run_id, stage_index, stage_id, status) values (${runId}, ${stageIndex}, ${stageId}, 'RUNNING')`;
}

export async function listStages(db: Db, runId: string): Promise<StageRecord[]> {
  const rows = await db<DbRow[]>`select * from stages where run_id = ${runId} order by stage_index`;
  return rows.map(decodeStage);
}

export async function closeStage(db: Db, runId: string, stageIndex: number, status: StageStatus, resultMd: string | null): Promise<void> {
  await db`update stages set status = ${status}, result_md = ${resultMd}, closed_at = clock_timestamp()
    where run_id = ${runId} and stage_index = ${stageIndex}`;
}

/** Moves the RUNNING stage of a run that stops to `status`. */
export async function stopRunningStage(db: Db, runId: string, status: StageStatus): Promise<void> {
  await db`update stages set status = ${status}, closed_at = clock_timestamp() where run_id = ${runId} and status = 'RUNNING'`;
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
  writes_code: boolean;
  repository: string | null;
  actions: string[];
  content: string | null;
  resolves_step_id: string | null;
}

export async function insertSteps(db: Db, runId: string, steps: readonly NewStep[]): Promise<void> {
  for (const step of steps) {
    await db`insert into steps (run_id, step_id, stage_index, local_id, ordinal, type, source, instruction_step_id, depends_on,
        writes_code, repository, actions, content, status, resolves_step_id)
      values (${runId}, ${step.step_id}, ${step.stage_index}, ${step.local_id}, ${step.ordinal}, ${step.type}, ${step.source},
        ${step.instruction_step_id}, ${step.depends_on}::text[], ${step.writes_code}, ${step.repository}, ${step.actions}::text[],
        ${step.content}, 'PENDING', ${step.resolves_step_id})`;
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

/** H6: a declared code-writing step takes the run's only repository at its first claim. */
export async function setStepRepository(db: Db, runId: string, stepId: string, repository: string): Promise<void> {
  await db`update steps set repository = ${repository} where run_id = ${runId} and step_id = ${stepId}`;
}

export async function setStartCommit(db: Db, runId: string, stepId: string, commit: string): Promise<void> {
  await db`update steps set start_commit = ${commit} where run_id = ${runId} and step_id = ${stepId}`;
}

/** G5: a code-writing step finished with a new head and waits to merge. */
export async function queueMerge(db: Db, runId: string, stepId: string, headCommit: string): Promise<void> {
  await db`update steps set head_commit = ${headCommit}, branch = ${`ginkgo/${runId}/${stepId}`}, merge_state = 'PENDING',
      merge_queued_at = clock_timestamp(), updated_at = clock_timestamp()
    where run_id = ${runId} and step_id = ${stepId}`;
}

export async function recordHeadCommit(db: Db, runId: string, stepId: string, headCommit: string): Promise<void> {
  await db`update steps set head_commit = ${headCommit} where run_id = ${runId} and step_id = ${stepId}`;
}

export async function setMergeState(db: Db, runId: string, stepId: string, state: "MERGED" | "CONFLICT"): Promise<void> {
  await db`update steps set merge_state = ${state}, updated_at = clock_timestamp() where run_id = ${runId} and step_id = ${stepId}`;
}

/** Protocol §7: when a run stops, its pending merges are abandoned. */
export async function abandonPendingMerges(db: Db, runId: string): Promise<void> {
  await db`update steps set merge_state = 'ABANDONED', updated_at = clock_timestamp()
    where run_id = ${runId} and merge_state = 'PENDING'`;
}

/** Cancels every step that is not finished; `keepRunning` leaves RUNNING steps alone (cancel, O3). */
export async function cancelOpenSteps(db: Db, runId: string, keepRunning: boolean): Promise<void> {
  await db`update steps set status = 'CANCELLED', updated_at = clock_timestamp()
    where run_id = ${runId} and status not in ('DONE', 'NO_OP', 'FAILED', 'CANCELLED')
      and (not ${keepRunning}::boolean or status <> 'RUNNING')`;
}

/** G4: PENDING dependents of the conflicted step also depend on the resolve step. */
export async function addDependencyToDependents(db: Db, runId: string, conflicted: string, resolve: string): Promise<void> {
  await db`update steps set depends_on = array_append(depends_on, ${resolve}::text), updated_at = clock_timestamp()
    where run_id = ${runId} and status = 'PENDING' and ${conflicted}::text = any(depends_on)`;
}

/** Steps waiting to merge, oldest first (G3), at most `limitPerRepository` of each repository (H8). */
export async function pendingMergeSteps(db: Db, runId: string, limitPerRepository: number): Promise<StepRecord[]> {
  const rows = await db<DbRow[]>`select * from (
      select s.*, row_number() over (partition by s.repository order by s.merge_queued_at, s.ordinal) as queue_position
      from steps s where s.run_id = ${runId} and s.merge_state = 'PENDING'
    ) queued
    where queue_position <= ${limitPerRepository}
    order by merge_queued_at, ordinal`;
  return rows.map(decodeStep);
}

/** `result_md` of the last DONE or NO_OP attempt of a step (protocol §10). */
export async function stepResult(db: Db, runId: string, stepId: string): Promise<string | null> {
  const rows = await db<DbRow[]>`select result_md from attempts
    where run_id = ${runId} and step_id = ${stepId} and status in ('DONE', 'NO_OP')
    order by finished_at desc, started_at desc limit 1`;
  const value = rows[0]?.["result_md"];
  return typeof value === "string" ? value : null;
}
