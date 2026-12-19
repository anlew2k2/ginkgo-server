// Query of getRunTimeline, shared by REST (URL search parameters) and MCP (tool arguments): one schema, then typed values.
import { invalidRequest, type ApiError } from "../../domain/errors.ts";
import { parseTimelineCursor, TIMELINE_START, type TimelineCursor } from "../../domain/timeline.ts";
import { asString, type UnknownRecord } from "../../lib/decode.ts";
import { validateSchema } from "./validate.ts";

export interface TimelineQuery {
  after: TimelineCursor;
  limit: number;
}

/** Default and bounds of `limit` (contract): each of the two arrays holds at most `limit` items. */
const DEFAULT_LIMIT = 1000;

const TIMELINE_QUERY = {
  type: "object",
  additionalProperties: false,
  properties: {
    after: { type: "string", pattern: "^t(0|[1-9][0-9]{0,18})\\.e(0|[1-9][0-9]{0,18})$" },
    limit: { type: "integer", minimum: 1, maximum: 2000 },
  },
} as const;

const MIN_LIMIT = 1;
const MAX_LIMIT = 2000;

/** The one error of an invalid `limit`, whatever the transport and whatever is wrong with it (type, fraction, range). */
function invalidLimit(): ApiError {
  return invalidRequest(`limit must be an integer from ${MIN_LIMIT} to ${MAX_LIMIT}`);
}

function checkLimit(value: unknown): number {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= MIN_LIMIT && value <= MAX_LIMIT) return value;
  throw invalidLimit();
}

/** Validates the decoded getRunTimeline inputs (MCP arguments without `run_id`, or REST parameters after `timelineParams`). */
export function decodeTimelineQuery(input: UnknownRecord): TimelineQuery {
  // `limit` first, with its own error, so REST text and MCP numbers that mean the same answer the same body.
  const limit = input["limit"] === undefined ? DEFAULT_LIMIT : checkLimit(input["limit"]);
  validateSchema("query_getRunTimeline", TIMELINE_QUERY, input, "query");
  return {
    after: input["after"] === undefined ? TIMELINE_START : parseTimelineCursor(asString(input["after"], "after")),
    limit,
  };
}

/** Decimal text: optional minus, integer digits without a leading zero, optional fraction digits. */
const DECIMAL = /^(-?)(0|[1-9][0-9]*)(?:\.([0-9]+))?$/;
/** Digits beyond which an integer part is out of range anyway (and beyond exact doubles). */
const MAX_INTEGER_DIGITS = 15;

/**
 * The REST `limit` text as the integer it denotes, judged on the text before any conversion: a double would round
 * 2000.000000000000001 or 1999.999999999999999 to 2000. Text that is not decimal, has a non-zero fraction, or has an
 * integer part too long to be in range answers the shared limit error; an integral value (2000 or 2000.0) is handed
 * on as a number, so its range is judged once, with MCP's numbers, in `decodeTimelineQuery`.
 */
function integralLimit(text: string): number {
  const match = DECIMAL.exec(text);
  if (match === null) throw invalidLimit();
  const [, sign = "", digits = "", fraction = ""] = match;
  if (/[1-9]/.test(fraction) || digits.length > MAX_INTEGER_DIGITS) throw invalidLimit();
  return sign === "-" ? -Number(digits) : Number(digits);
}

/** REST `GET /runs/{run_id}/timeline`: URL parameters to the inputs `decodeTimelineQuery` validates. Unknown ones are ignored. */
export function timelineParams(params: URLSearchParams): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const after = params.get("after");
  if (after !== null) out["after"] = after;
  const limit = params.get("limit");
  if (limit !== null) {
    out["limit"] = integralLimit(limit);
  }
  return out;
}
