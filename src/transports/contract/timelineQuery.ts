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

/** REST `GET /runs/{run_id}/timeline`: URL parameters to the inputs `decodeTimelineQuery` validates. Unknown ones are ignored. */
export function timelineParams(params: URLSearchParams): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const after = params.get("after");
  if (after !== null) out["after"] = after;
  const limit = params.get("limit");
  if (limit !== null) {
    // A decimal number is handed on as a number, so its range and fraction are judged once, in `decodeTimelineQuery`;
    // any other text is not a number at all.
    if (!/^-?(0|[1-9][0-9]{0,15})(\.[0-9]{1,15})?$/.test(limit)) throw invalidLimit();
    out["limit"] = Number(limit);
  }
  return out;
}
