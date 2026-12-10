// Attempt inputs (protocol §10): which refs a claim lists, and the rendering of transcript.md and attempts.md.
import type { AttemptStatus, FailureCause, StepStatus, StepType } from "./vocabulary.ts";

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
  resolves_step_id: string | null;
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
      .sort((a, b) => a.ordinal - b.ordinal)
      .map((other) => other.step_id);
  }
  if (step.type === "resolve") return step.resolves_step_id === null ? [] : [step.resolves_step_id];
  return [...step.depends_on];
}

/** Inputs of a STEP claim in protocol order: task, transcript, stages, plan, deps, attempts. */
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

export function renderTranscript(entries: readonly TranscriptEntry[]): string {
  if (entries.length === 0) return "# Transcript\n\n_None._\n";
  const parts = entries.map(
    (entry) =>
      `## Question #${entry.number} — ${entry.step_id}\n\n${entry.body}\n\n### Answer\n\n${entry.answer ?? "_Not answered yet._"}\n`,
  );
  return `# Transcript\n\n${parts.join("\n")}`;
}

export interface EarlierAttempt {
  status: AttemptStatus;
  cause: FailureCause | null;
  detail: string | null;
}

export const ATTEMPT_DETAIL_LIMIT = 2000;

export function renderAttempts(attempts: readonly EarlierAttempt[]): string {
  if (attempts.length === 0) return "# Earlier attempts\n\n_None._\n";
  const lines = attempts.map((attempt, index) => {
    const cause = attempt.cause === null ? "" : ` (${attempt.cause})`;
    const detail = attempt.detail === null || attempt.detail.length === 0 ? "-" : attempt.detail.slice(0, ATTEMPT_DETAIL_LIMIT);
    return `- Attempt ${index + 1} — ${attempt.status}${cause}: ${detail}`;
  });
  return `# Earlier attempts\n\n${lines.join("\n")}\n`;
}
