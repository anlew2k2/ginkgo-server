// Query of getRunTimeline, shared by REST (URL search parameters) and MCP (tool arguments): one schema, then typed values.
import { invalidRequest } from "../../domain/errors.ts";
import { parseTimelineCursor, TIMELINE_START, type TimelineCursor } from "../../domain/timeline.ts";
import { asInteger, asString, type UnknownRecord } from "../../lib/decode.ts";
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

/** Validates the decoded getRunTimeline inputs (MCP arguments without `run_id`, or REST parameters after `timelineParams`). */
export function decodeTimelineQuery(input: UnknownRecord): TimelineQuery {
  validateSchema("query_getRunTimeline", TIMELINE_QUERY, input, "query");
  return {
    after: input["after"] === undefined ? TIMELINE_START : parseTimelineCursor(asString(input["after"], "after")),
    limit: input["limit"] === undefined ? DEFAULT_LIMIT : asInteger(input["limit"], "limit"),
  };
}

/** REST `GET /runs/{run_id}/timeline`: URL parameters to the inputs `decodeTimelineQuery` validates. Unknown ones are ignored. */
export function timelineParams(params: URLSearchParams): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const after = params.get("after");
  if (after !== null) out["after"] = after;
  const limit = params.get("limit");
  if (limit !== null) {
    if (!/^(0|[1-9][0-9]{0,3})$/.test(limit)) throw invalidRequest("limit must be an integer from 1 to 2000");
    out["limit"] = Number(limit);
  }
  return out;
}
