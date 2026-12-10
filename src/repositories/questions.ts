// HITL questions (O6): numbered per task, one per NEEDS_HUMAN attempt.
import type { QuestionRecord } from "../domain/entities.ts";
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
