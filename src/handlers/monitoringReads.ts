// API 3.4 monitoring reads (protocol §14), shared by REST and MCP: searchRuns, listQuestions and listWorkers.
// searchRuns and listWorkers expire the caller's own lapsed leases and holds first (bounded by the expiry batch);
// listQuestions authorizes its task before it expires anything (A19). Another user's work is never expired by these
// reads.
import { invalidRequest, notFound } from "../domain/errors.ts";
import type { QuestionListQuery, RunSearchQuery } from "../domain/monitoring.ts";
import type { Priority, TaskStatus } from "../domain/vocabulary.ts";
import { inReadSnapshot } from "../repositories/db.ts";
import { questionHistory, type QuestionHistoryRow } from "../repositories/questions.ts";
import { readAsOf, readRunRevision, type Watermark } from "../repositories/revision.ts";
import { findRunOfUser } from "../repositories/runs.ts";
import { searchRunRows, type RunListRow } from "../repositories/runSearch.ts";
import { heldRunsOfWorkers, loadOfWorkers, runningAttemptsOfWorkers, workersOfUser } from "../repositories/workerSummaries.ts";
import type { HandlerDeps, UserCaller } from "./context.ts";
import { expireLapsed } from "./engine/expiry.ts";
import { authorizeTask } from "./readAccess.ts";
import { runBody, type RunBody } from "./views.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface RunningAttemptBody {
  attempt_id: string;
  step_id: string;
  started_at: string;
  lease_expires_at: string;
}

export interface RunListItemBody extends RunBody {
  task_title: string;
  task_status: TaskStatus;
  priority: Priority;
  status_since: string;
  current_stage_id: string | null;
  open_question_count: number;
  ready_step_count: number;
  ready_since: string | null;
  hold_expires_at: string | null;
  worker_last_seen_at: string | null;
  running_attempt: RunningAttemptBody | null;
}

export interface RunSearchBody {
  runs: RunListItemBody[];
  next_cursor: string | null;
  /** Database time taken before the runs are read; pollers overlap `status_changed_after` with it (protocol §14). */
  as_of: string;
}

/** Opaque keyset cursor: base64url of `<started_at in microseconds>:<run_id>`. */
function decodeRunCursor(cursor: string): { startedUs: string; runId: string } {
  const text = Buffer.from(cursor, "base64url").toString("utf8");
  const match = /^([0-9]{1,17}):(.{36})$/.exec(text);
  const runId = match?.[2] ?? "";
  if (match === null || !UUID.test(runId)) throw invalidRequest("cursor is not valid");
  return { startedUs: match[1] ?? "", runId };
}

function encodeRunCursor(row: RunListRow): string {
  return Buffer.from(`${row.startedUs}:${row.run.run_id}`, "utf8").toString("base64url");
}

function runListItem(row: RunListRow): RunListItemBody {
  const attempt = row.runningAttempt;
  return {
    ...runBody(row.run, row.workerName),
    task_title: row.taskTitle,
    task_status: row.taskStatus,
    priority: row.priority,
    status_since: row.statusSince.toISOString(),
    current_stage_id: row.currentStageId,
    open_question_count: row.openQuestionCount,
    ready_step_count: row.readyStepCount,
    ready_since: row.readySince?.toISOString() ?? null,
    hold_expires_at: row.holdExpiresAt?.toISOString() ?? null,
    worker_last_seen_at: row.workerName === null ? null : (row.workerLastSeenAt?.toISOString() ?? null),
    running_attempt:
      attempt === null
        ? null
        : {
            attempt_id: attempt.attempt_id,
            step_id: attempt.step_id,
            started_at: attempt.started_at.toISOString(),
            lease_expires_at: attempt.lease_expires_at.toISOString(),
          },
  };
}

/** GET /runs: the caller's runs across tasks, newest first by (started_at, run_id). */
export async function searchRuns(deps: HandlerDeps, user: UserCaller, query: RunSearchQuery): Promise<RunSearchBody> {
  const after = query.cursor === null ? null : decodeRunCursor(query.cursor);
  await expireLapsed(deps, { userId: user.userId });
  const asOf = await readAsOf(deps.sql);
  const rows = await searchRunRows(deps.sql, {
    userId: user.userId,
    statuses: query.statuses,
    workflow: query.workflow,
    workflowVersion: query.workflowVersion,
    startedAfter: query.startedAfter,
    startedBefore: query.startedBefore,
    latestOnly: query.latestOnly,
    statusChangedAfter: query.statusChangedAfter,
    after,
    limit: query.limit + 1,
  });
  const page = rows.slice(0, query.limit);
  const last = page.at(-1);
  return {
    runs: page.map(runListItem),
    next_cursor: rows.length > query.limit && last !== undefined ? encodeRunCursor(last) : null,
    as_of: asOf.toISOString(),
  };
}

export interface QuestionRecordBody {
  number: number;
  run_id: string;
  step_id: string;
  attempt_id: string;
  body: string;
  opened_at: string;
  answer: string | null;
  answered_at: string | null;
  closed_at: string | null;
}

export interface QuestionListBody {
  questions: QuestionRecordBody[];
  next_cursor: string | null;
  /** The run's watermark, read in the same snapshot as the page, when the call names a run; otherwise null. */
  watermark: Watermark | null;
}

/** Opaque keyset cursor: base64url of the last question number of the page. */
function decodeQuestionCursor(cursor: string): number {
  const text = Buffer.from(cursor, "base64url").toString("utf8");
  if (!/^[1-9][0-9]{0,8}$/.test(text)) throw invalidRequest("cursor is not valid");
  return Number(text);
}

function questionRecordBody(row: QuestionHistoryRow): QuestionRecordBody {
  return {
    number: row.question.number,
    run_id: row.question.run_id,
    step_id: row.question.step_id,
    attempt_id: row.attempt_id,
    body: row.question.body,
    opened_at: row.question.opened_at.toISOString(),
    answer: row.question.answer,
    answered_at: row.answered_at?.toISOString() ?? null,
    closed_at: row.question.closed_at?.toISOString() ?? null,
  };
}

/** GET /tasks/{task_id}/questions: the task's questions, open and closed, by number; optionally of one of its runs. */
export async function listQuestions(deps: HandlerDeps, user: UserCaller, taskId: string, query: QuestionListQuery): Promise<QuestionListBody> {
  const afterNumber = query.cursor === null ? 0 : decodeQuestionCursor(query.cursor);
  const runId = query.runId;
  if (runId !== null) {
    const run = await findRunOfUser(deps.sql, runId, user.userId);
    if (run === null || run.task_id !== taskId.toLowerCase()) throw notFound("run");
  }
  await authorizeTask(deps, user, taskId);
  return inReadSnapshot(deps.sql, async (tx) => {
    const rows = await questionHistory(tx, { taskId, runId, afterNumber, limit: query.limit + 1 });
    const page = rows.slice(0, query.limit);
    const last = page.at(-1);
    return {
      questions: page.map(questionRecordBody),
      next_cursor: rows.length > query.limit && last !== undefined ? Buffer.from(String(last.question.number), "utf8").toString("base64url") : null,
      watermark: runId === null ? null : (await readRunRevision(tx, runId)).watermark,
    };
  });
}

/** At most this many workers per reply, and this many held runs and running attempts per worker. */
const WORKER_LIMIT = 200;
const WORKER_ITEM_LIMIT = 100;

export interface WorkerSummaryBody {
  worker_id: string;
  name: string;
  last_seen_at: string | null;
  last_version: string | null;
  created_at: string;
  held_runs: Array<{ run_id: string; task_id: string; hold_expires_at: string | null }>;
  held_run_count: number;
  running_attempts: Array<RunningAttemptBody & { run_id: string }>;
  running_attempt_count: number;
  foreign_held_run_count: number;
  foreign_running_attempt_count: number;
}

export interface WorkerListBody {
  workers: WorkerSummaryBody[];
  truncated: boolean;
  as_of: string;
}

/** GET /workers: the caller's workers, oldest first; nested work only of the caller's tasks, other users' work counted. */
export async function listWorkers(deps: HandlerDeps, user: UserCaller): Promise<WorkerListBody> {
  await expireLapsed(deps, { userId: user.userId });
  return inReadSnapshot(deps.sql, async (tx) => {
    const asOf = await readAsOf(tx);
    const found = await workersOfUser(tx, user.userId, WORKER_LIMIT + 1);
    const workers = found.slice(0, WORKER_LIMIT);
    const ids = workers.map((worker) => worker.worker_id);
    const held = await heldRunsOfWorkers(tx, user.userId, ids, WORKER_ITEM_LIMIT);
    const running = await runningAttemptsOfWorkers(tx, user.userId, ids, WORKER_ITEM_LIMIT);
    const loads = new Map((await loadOfWorkers(tx, user.userId, ids)).map((load) => [load.worker_id, load]));
    return {
      workers: workers.map((worker) => {
        const load = loads.get(worker.worker_id);
        return {
          worker_id: worker.worker_id,
          name: worker.name,
          last_seen_at: worker.last_seen_at?.toISOString() ?? null,
          last_version: worker.last_version,
          created_at: worker.created_at.toISOString(),
          held_runs: held
            .filter((run) => run.worker_id === worker.worker_id)
            .map((run) => ({ run_id: run.run_id, task_id: run.task_id, hold_expires_at: run.hold_expires_at?.toISOString() ?? null })),
          held_run_count: load?.held_runs ?? 0,
          running_attempts: running
            .filter((attempt) => attempt.worker_id === worker.worker_id)
            .map((attempt) => ({
              attempt_id: attempt.attempt_id,
              run_id: attempt.run_id,
              step_id: attempt.step_id,
              started_at: attempt.started_at.toISOString(),
              lease_expires_at: attempt.lease_expires_at.toISOString(),
            })),
          running_attempt_count: load?.running_attempts ?? 0,
          foreign_held_run_count: load?.foreign_held_runs ?? 0,
          foreign_running_attempt_count: load?.foreign_running_attempts ?? 0,
        };
      }),
      truncated: found.length > WORKER_LIMIT,
      as_of: asOf.toISOString(),
    };
  });
}
