// Decoded queries of the API 3.4 monitoring reads (protocol §14): searchRuns and listQuestions.
import type { RunStatus } from "./vocabulary.ts";

export interface RunSearchQuery {
  /** Run statuses to keep (one or several); null keeps every status. */
  statuses: RunStatus[] | null;
  workflow: string | null;
  workflowVersion: string | null;
  /** RFC 3339 times; both bounds are strict. */
  startedAfter: string | null;
  startedBefore: string | null;
  /** Keep only each task's newest run, chosen before the other filters apply. */
  latestOnly: boolean;
  /** RFC 3339 time: only runs whose run status since is strictly later. */
  statusChangedAfter: string | null;
  limit: number;
  cursor: string | null;
}

export interface QuestionListQuery {
  /** Only the questions of this run of the task; the reply then carries its watermark. */
  runId: string | null;
  limit: number;
  cursor: string | null;
}
