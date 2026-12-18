// Decoded queries and opaque cursors of the API 3.4 monitoring reads (protocol §14): searchRuns and listQuestions.
// A cursor is unpadded base64url of a payload text; only the canonical encoding of a well-formed payload decodes.
import type { RunStatus } from "./vocabulary.ts";

/** Keyset position of searchRuns: a run's started_at in microseconds since the epoch, then its id. */
export interface RunPosition {
  startedUs: string;
  runId: string;
}

export interface RunSearchQuery {
  /** Run statuses to keep (one or several); null keeps every status. */
  statuses: RunStatus[] | null;
  workflow: string | null;
  workflowVersion: string | null;
  /** Canonical UTC times with microseconds (`YYYY-MM-DDTHH:MM:SS.ffffffZ`); both bounds are strict. */
  startedAfter: string | null;
  startedBefore: string | null;
  /** Keep only each task's newest run, chosen before the other filters apply. */
  latestOnly: boolean;
  /** Canonical UTC time: only runs whose run status since is strictly later. */
  statusChangedAfter: string | null;
  limit: number;
  /** Rows strictly after this position in (started_at, run_id) descending order; null for the first page. */
  after: RunPosition | null;
}

export interface QuestionListQuery {
  /** Only the questions of this run of the task; the reply then carries its watermark. */
  runId: string | null;
  limit: number;
  /** Questions with a larger number; 0 for the first page. */
  afterNumber: number;
}

/** Largest question number (PostgreSQL integer). */
export const MAX_QUESTION_NUMBER = 2_147_483_647;

const RUN_POSITION = /^(0|[1-9][0-9]{0,17}):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
const QUESTION_POSITION = /^[1-9][0-9]{0,9}$/;

function encodeCursor(payload: string): string {
  return Buffer.from(payload, "utf8").toString("base64url");
}

/**
 * The payload of a canonical cursor, or null when the text is not the canonical encoding of a UTF-8 payload. Node
 * decodes leniently (whitespace, padding, the standard alphabet, spare bits); re-encoding rejects every such variant.
 */
function cursorPayload(cursor: string): string | null {
  const payload = Buffer.from(cursor, "base64url").toString("utf8");
  return encodeCursor(payload) === cursor ? payload : null;
}

export function encodeRunCursor(position: RunPosition): string {
  return encodeCursor(`${position.startedUs}:${position.runId}`);
}

export function decodeRunCursor(cursor: string): RunPosition | null {
  const match = RUN_POSITION.exec(cursorPayload(cursor) ?? "");
  if (match === null) return null;
  return { startedUs: match[1] ?? "", runId: match[2] ?? "" };
}

export function encodeQuestionCursor(number: number): string {
  return encodeCursor(String(number));
}

export function decodeQuestionCursor(cursor: string): number | null {
  const payload = cursorPayload(cursor) ?? "";
  if (!QUESTION_POSITION.test(payload)) return null;
  const number = Number(payload);
  return number <= MAX_QUESTION_NUMBER ? number : null;
}
