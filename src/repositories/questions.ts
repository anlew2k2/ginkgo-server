// HITL questions (O6): numbered per task, one per NEEDS_HUMAN attempt.
import type { QuestionRecord } from "../domain/entities.ts";
import { RUN_STATUSES, type RunStatus } from "../domain/vocabulary.ts";
import { asNullableDate, asOneOf, asString } from "../lib/decode.ts";
import type { Db, DbRow } from "./db.ts";
import { decodeQuestion } from "./rows.ts";

export async function insertQuestion(
  db: Db,
  question: { taskId: string; number: number; runId: string; stepId: string; attemptId: string; body: string },
): Promise<void> {
  await db`insert into questions (task_id, number, run_id, step_id, attempt_id, body)
    values (${question.taskId}, ${question.number}, ${question.runId}, ${question.stepId}, ${question.attemptId}, ${question.body})`;
}

export async function questionsOfRun(db: Db, runId: string): Promise<QuestionRecord[]> {
  const rows = await db<DbRow[]>`select * from questions where run_id = ${runId} order by number`;
  return rows.map(decodeQuestion);
}

/**
 * Questions of the runs of the same task that started before `runId` (a restarted task, protocol §10), with each run's
 * status, oldest run first, then by number.
 */
export async function questionsOfEarlierRuns(db: Db, runId: string): Promise<Array<{ run_id: string; run_status: RunStatus; question: QuestionRecord }>> {
  const rows = await db<DbRow[]>`select q.*, r.status as run_status from questions q
    join runs r on r.run_id = q.run_id
    join runs current on current.run_id = ${runId}
    where r.task_id = current.task_id and r.run_id <> current.run_id and r.started_at <= current.started_at
    order by r.started_at, r.run_id, q.number`;
  return rows.map((row) => ({
    run_id: asString(row["run_id"], "questions.run_id"),
    run_status: asOneOf(row["run_status"], RUN_STATUSES, "runs.status"),
    question: decodeQuestion(row),
  }));
}

export async function openQuestionsOfRun(db: Db, runId: string): Promise<QuestionRecord[]> {
  const rows = await db<DbRow[]>`select * from questions where run_id = ${runId} and closed_at is null order by number`;
  return rows.map(decodeQuestion);
}

export async function closeOpenQuestions(db: Db, runId: string): Promise<void> {
  await db`update questions set closed_at = clock_timestamp() where run_id = ${runId} and closed_at is null`;
}

/** Locks one question of a task. */
export async function lockQuestion(db: Db, taskId: string, number: number): Promise<QuestionRecord | null> {
  const rows = await db<DbRow[]>`select * from questions where task_id = ${taskId} and number = ${number} for update`;
  const row = rows[0];
  return row === undefined ? null : decodeQuestion(row);
}

export async function answerQuestion(db: Db, taskId: string, number: number, text: string): Promise<void> {
  await db`update questions set answer = ${text}, answered_at = clock_timestamp(), closed_at = clock_timestamp()
    where task_id = ${taskId} and number = ${number}`;
}

/** A question with everything listQuestions shows (API 3.4): who asked it and when it was answered. */
export interface QuestionHistoryRow {
  question: QuestionRecord;
  attempt_id: string;
  answered_at: Date | null;
}

/** Questions of a task (optionally of one of its runs) after `afterNumber`, by number; at most `limit`. */
export async function questionHistory(
  db: Db,
  query: { taskId: string; runId: string | null; afterNumber: number; limit: number },
): Promise<QuestionHistoryRow[]> {
  const rows = await db<DbRow[]>`select * from questions
    where task_id = ${query.taskId} and (${query.runId}::uuid is null or run_id = ${query.runId}::uuid) and number > ${query.afterNumber}
    order by number limit ${query.limit}`;
  return rows.map((row) => ({
    question: decodeQuestion(row),
    attempt_id: asString(row["attempt_id"], "questions.attempt_id"),
    answered_at: asNullableDate(row["answered_at"], "questions.answered_at"),
  }));
}
