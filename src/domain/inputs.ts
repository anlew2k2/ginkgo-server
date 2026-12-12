// Attempt inputs (protocol §10): which refs a claim lists, and the rendering of transcript.md and attempts.md.
import type { AttemptStatus, FailureCause, ReleasedBy, RunStatus, StepStatus, StepType } from "./vocabulary.ts";

export interface InputRef {
  name: string;
  ref: string;
}

export interface InputStep {
  step_id: string;
  stage_index: number;
  ordinal: number;
  type: StepType;
  status: StepStatus;
  depends_on: readonly string[];
}

export interface InputContext {
  step: InputStep;
  /** Every step of the step's stage. */
  stageSteps: readonly InputStep[];
  /** Ids of the closed earlier stages, in stage order. */
  closedEarlierStages: readonly string[];
}

function input(ref: string): InputRef {
  return { name: `${ref}.md`, ref };
}

function dependencyKeys(context: InputContext): string[] {
  const { step, stageSteps } = context;
  if (step.type === "synthesis") {
    return [...stageSteps]
      .filter((other) => other.step_id !== step.step_id && (other.status === "DONE" || other.status === "NO_OP"))
      .toSorted((a, b) => a.ordinal - b.ordinal)
      .map((other) => other.step_id);
  }
  return [...step.depends_on];
}

/** Inputs of a claim in protocol order: task, transcript, stages, plan, deps, attempts. */
export function inputRefsFor(context: InputContext): InputRef[] {
  const refs: InputRef[] = [input("task"), input("transcript")];
  for (const stageId of context.closedEarlierStages) refs.push(input(`stages/${stageId}`));
  const planDone = context.stageSteps.some((other) => other.type === "plan" && other.status === "DONE");
  if (context.step.type !== "plan" && planDone) refs.push(input("plan"));
  for (const key of dependencyKeys(context)) refs.push(input(`deps/${key}`));
  refs.push(input("attempts"));
  return refs;
}

export interface TranscriptEntry {
  number: number;
  step_id: string;
  body: string;
  answer: string | null;
}

/** The questions of an earlier run of the same task (a restarted task, protocol §10). */
export interface EarlierRunTranscript {
  run_id: string;
  status: RunStatus;
  entries: readonly TranscriptEntry[];
}

function renderEntries(entries: readonly TranscriptEntry[]): string {
  if (entries.length === 0) return "_None._\n";
  return entries
    .map((entry) => `## Question #${entry.number} — ${entry.step_id}\n\n${entry.body}\n\n### Answer\n\n${entry.answer ?? "_Not answered yet._"}\n`)
    .join("\n");
}

/**
 * transcript.md: the current run's questions. Earlier runs of the task that asked questions come first, oldest first,
 * each under `# Earlier run <run_id> (<status>)`, and the current run's then go under `# This run`.
 */
export function renderTranscript(entries: readonly TranscriptEntry[], earlierRuns: readonly EarlierRunTranscript[] = []): string {
  const earlier = earlierRuns.filter((run) => run.entries.length > 0);
  if (earlier.length === 0) return `# Transcript\n\n${renderEntries(entries)}`;
  const sections = earlier.map((run) => `# Earlier run ${run.run_id} (${run.status})\n\n${renderEntries(run.entries)}`);
  sections.push(`# This run\n\n${renderEntries(entries)}`);
  return `# Transcript\n\n${sections.join("\n")}`;
}

export interface EarlierAttempt {
  status: AttemptStatus;
  cause: FailureCause | null;
  detail: string | null;
  /** Set on an attempt a release cancelled (NG4): who released the run and why. */
  release: { by: ReleasedBy; reason: string | null } | null;
}

export const ATTEMPT_DETAIL_LIMIT = 2000;

export function renderAttempts(attempts: readonly EarlierAttempt[]): string {
  if (attempts.length === 0) return "# Earlier attempts\n\n_None._\n";
  const lines = attempts.map((attempt, index) => {
    const note = attempt.release === null ? attempt.cause : `released by ${attempt.release.by}`;
    const cause = note === null ? "" : ` (${note})`;
    const text = attempt.release === null ? attempt.detail : attempt.release.reason;
    const detail = text === null || text.length === 0 ? "-" : text.slice(0, ATTEMPT_DETAIL_LIMIT);
    return `- Attempt ${index + 1} — ${attempt.status}${cause}: ${detail}`;
  });
  return `# Earlier attempts\n\n${lines.join("\n")}\n`;
}
