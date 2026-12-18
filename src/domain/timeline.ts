// Run timeline (protocol §14): the timeline cursor `t<transition_id>.e<event_id>`, completeness against the run's
// watermark, and the event projection of a stored event onto the contract's RunEvent. Ids are bigint decimal strings,
// compared as BigInt, never as JS numbers.
import { DecodeError, isRecord, type UnknownRecord } from "../lib/decode.ts";

/** Kinds of stored events (`events.kind`). */
export const RUN_EVENT_KINDS = ["QUESTION_OPENED", "RUN_DONE", "RUN_FAILED", "RUN_CANCELLED", "LEASE_LOST", "RUN_RELEASED"] as const;
export type RunEventKind = (typeof RUN_EVENT_KINDS)[number];

/** Who ended a run's hold, as `RUN_RELEASED` records it. */
const RELEASE_CAUSES = ["lease", "hitl", "worker", "user"] as const;
type ReleaseCause = (typeof RELEASE_CAUSES)[number];

/** The last transition and event a reader has seen of one run. */
export interface TimelineCursor {
  transitionId: string;
  eventId: string;
}

export const TIMELINE_START: TimelineCursor = { transitionId: "0", eventId: "0" };

/** A run's latest transition and event ids (the same shape as the run revision's watermark). */
export interface TimelineWatermark {
  transition_id: string;
  event_id: string;
}

export interface StoredRunEvent {
  event_id: string;
  kind: string;
  created_at: Date;
  payload: unknown;
}

export interface RunEventView {
  event_id: string;
  kind: RunEventKind;
  created_at: string;
  summary: string | null;
  finished_early_at_stage: string | null;
  attempt_id: string | null;
  step_id: string | null;
  released_by: ReleaseCause | null;
  worker_name: string | null;
  reason: string | null;
}

/** The contract's `after` pattern: up to 19 digits, no leading zero. */
const CURSOR = /^t(0|[1-9][0-9]{0,18})\.e(0|[1-9][0-9]{0,18})$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** `StepKey` of the contract. */
const STEP_KEY = /^[a-z][a-z0-9-]{0,31}\.[a-z][a-z0-9.-]{0,127}$/;
/** `StageId` of the contract. */
const STAGE_ID = /^[a-z][a-z0-9-]{0,31}$/;

/** Bounds of the RunEvent text fields (maxLength, in code points). */
const SUMMARY_MAX = 500;
const STAGE_MAX = 32;
const WORKER_NAME_MAX = 200;
const REASON_MAX = 2000;

/** Parses `t<transition_id>.e<event_id>`. Ids may exceed the bigint range; no stored id can, so such a page is empty. */
export function parseTimelineCursor(text: string): TimelineCursor {
  const match = CURSOR.exec(text);
  if (match === null) throw new DecodeError(`after: ${JSON.stringify(text.slice(0, 50))} is not a cursor t<transition_id>.e<event_id>`);
  return { transitionId: match[1] ?? "0", eventId: match[2] ?? "0" };
}

export function formatTimelineCursor(cursor: TimelineCursor): string {
  return `t${cursor.transitionId}.e${cursor.eventId}`;
}

/** The cursor after a page: each array's last returned id, or the incoming cursor's id when that array was empty. */
export function nextTimelineCursor(after: TimelineCursor, lastTransitionId: string | null, lastEventId: string | null): string {
  return formatTimelineCursor({ transitionId: lastTransitionId ?? after.transitionId, eventId: lastEventId ?? after.eventId });
}

/** A page is complete when both arrays reached the watermark of its own snapshot. */
export function timelineComplete(reached: TimelineCursor, watermark: TimelineWatermark): boolean {
  return BigInt(reached.transitionId) >= BigInt(watermark.transition_id) && BigInt(reached.eventId) >= BigInt(watermark.event_id);
}

/**
 * Event projection: copies `summary`, `finished_early_at_stage`, `attempt_id`, `step_id`, `worker_name` and `reason`
 * when the payload holds a value of the right kind, maps `RUN_RELEASED`'s `by` to `released_by`, and answers null
 * otherwise. Text longer than the contract allows is cut by code point.
 */
export function projectRunEvent(event: StoredRunEvent): RunEventView {
  const kind = runEventKind(event.kind);
  const payload: UnknownRecord = isRecord(event.payload) ? event.payload : {};
  return {
    event_id: event.event_id,
    kind,
    created_at: event.created_at.toISOString(),
    summary: boundedText(payload["summary"], SUMMARY_MAX),
    finished_early_at_stage: matching(payload["finished_early_at_stage"], STAGE_ID, STAGE_MAX),
    attempt_id: matching(payload["attempt_id"], UUID, 36)?.toLowerCase() ?? null,
    step_id: matching(payload["step_id"], STEP_KEY, 161),
    released_by: kind === "RUN_RELEASED" ? releaseCause(payload["by"]) : null,
    worker_name: boundedText(payload["worker_name"], WORKER_NAME_MAX),
    reason: boundedText(payload["reason"], REASON_MAX),
  };
}

function runEventKind(value: string): RunEventKind {
  const kind = RUN_EVENT_KINDS.find((candidate) => candidate === value);
  // A stored kind outside the schema check is a server fault (500), not a bad request.
  if (kind === undefined) throw new Error(`events.kind: unknown kind ${JSON.stringify(value)}`);
  return kind;
}

function releaseCause(value: unknown): ReleaseCause | null {
  return RELEASE_CAUSES.find((candidate) => candidate === value) ?? null;
}

function boundedText(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  // JSON Schema maxLength counts code points, so cut by code point (Array.from iterates code points).
  const codePoints = Array.from(value);
  return codePoints.length <= max ? value : codePoints.slice(0, max).join("");
}

function matching(value: unknown, pattern: RegExp, max: number): string | null {
  if (typeof value !== "string" || value.length > max || !pattern.test(value)) return null;
  return value;
}
