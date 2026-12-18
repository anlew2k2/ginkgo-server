// GET /runs/{run_id}/timeline (protocol §14): a run's transitions and events after a timeline cursor, read in one
// snapshot with the run's watermark, so a page never reaches past the revision it reports.
import { notFound } from "../domain/errors.ts";
import { nextTimelineCursor, projectRunEvent, timelineComplete, type RunEventView, type TimelineCursor } from "../domain/timeline.ts";
import type { RunStatus } from "../domain/vocabulary.ts";
import { inReadSnapshot } from "../repositories/db.ts";
import { readRunRevision, type Watermark } from "../repositories/revision.ts";
import { findRunOfUser } from "../repositories/runs.ts";
import { listEventsPage, listTransitionsPage } from "../repositories/timeline.ts";
import type { HandlerDeps, UserCaller } from "./context.ts";
import { authorizeRun } from "./readAccess.ts";

export interface TimelineRequest {
  after: TimelineCursor;
  /** Bound of each array. */
  limit: number;
}

export interface TransitionBody {
  transition_id: string;
  entity_kind: "run" | "stage" | "step" | "attempt";
  entity_id: string;
  from_status: string | null;
  to_status: string;
  cause: string | null;
  at: string;
}

export interface RunTimelineBody {
  run_id: string;
  run_status: RunStatus;
  as_of: string;
  watermark: Watermark;
  transitions: TransitionBody[];
  events: RunEventView[];
  next_cursor: string;
  complete: boolean;
}

/**
 * Authorizes and expires first (A19), then reads the run status, `as_of`, the watermark and both pages in one
 * read-only snapshot. Each array holds the ids after the cursor up to the watermark, ascending, at most `limit`.
 * Polling from `next_cursor` loses nothing: every writer of a run holds its row lock, so its ids commit in order.
 */
export async function getRunTimeline(deps: HandlerDeps, user: UserCaller, runId: string, request: TimelineRequest): Promise<RunTimelineBody> {
  await authorizeRun(deps, user, runId);
  return inReadSnapshot(deps.sql, async (tx) => {
    const revision = await readRunRevision(tx, runId);
    const run = await findRunOfUser(tx, runId, user.userId);
    if (run === null) throw notFound("run");
    const { after, limit } = request;
    const transitions = await listTransitionsPage(tx, runId, { after: after.transitionId, upTo: revision.watermark.transition_id, limit });
    const events = await listEventsPage(tx, runId, { after: after.eventId, upTo: revision.watermark.event_id, limit });
    const lastTransition = transitions.at(-1)?.transition_id ?? null;
    const lastEvent = events.at(-1)?.event_id ?? null;
    const reached = { transitionId: lastTransition ?? after.transitionId, eventId: lastEvent ?? after.eventId };
    return {
      run_id: run.run_id,
      run_status: run.status,
      as_of: revision.as_of.toISOString(),
      watermark: { ...revision.watermark },
      transitions: transitions.map((transition) => ({ ...transition, at: transition.at.toISOString() })),
      events: events.map(projectRunEvent),
      next_cursor: nextTimelineCursor(after, lastTransition, lastEvent),
      complete: timelineComplete(reached, revision.watermark),
    };
  });
}
