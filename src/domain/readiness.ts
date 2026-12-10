// Readiness (protocol §6): which PENDING steps of the RUNNING stage become READY.
import type { MergeStateName, StepStatus, StepType } from "./vocabulary.ts";

export interface GraphStep {
  step_id: string;
  stage_index: number;
  ordinal: number;
  type: StepType;
  status: StepStatus;
  depends_on: readonly string[];
  merge_state: MergeStateName;
  resolves_step_id: string | null;
}

function isDoneOrNoOp(status: StepStatus): boolean {
  return status === "DONE" || status === "NO_OP";
}

/**
 * satisfied(d): `d` is DONE or NO_OP with merge NONE or MERGED; or `d` has merge CONFLICT and its latest resolve step
 * is satisfied. Unknown steps and cycles are never satisfied.
 */
export function createSatisfaction(steps: readonly GraphStep[]): (stepId: string) => boolean {
  const byId = new Map(steps.map((step) => [step.step_id, step]));
  const latestResolve = new Map<string, GraphStep>();
  for (const step of steps) {
    if (step.resolves_step_id === null) continue;
    const known = latestResolve.get(step.resolves_step_id);
    if (known === undefined || known.ordinal < step.ordinal) latestResolve.set(step.resolves_step_id, step);
  }
  const memo = new Map<string, boolean>();
  const visiting = new Set<string>();
  const satisfied = (stepId: string): boolean => {
    const cached = memo.get(stepId);
    if (cached !== undefined) return cached;
    const step = byId.get(stepId);
    if (step === undefined || visiting.has(stepId)) return false;
    visiting.add(stepId);
    let result = false;
    if (isDoneOrNoOp(step.status) && (step.merge_state === "NONE" || step.merge_state === "MERGED")) {
      result = true;
    } else if (step.merge_state === "CONFLICT") {
      const resolve = latestResolve.get(stepId);
      result = resolve !== undefined && satisfied(resolve.step_id);
    }
    visiting.delete(stepId);
    memo.set(stepId, result);
    return result;
  };
  return satisfied;
}

/** Step ids to move from PENDING to READY, in ordinal order. */
export function readySteps(steps: readonly GraphStep[], runningStageIndex: number): string[] {
  const satisfied = createSatisfaction(steps);
  const mergePending = steps.some((step) => step.merge_state === "PENDING");
  const ready: string[] = [];
  const candidates = steps
    .filter((step) => step.stage_index === runningStageIndex && step.status === "PENDING")
    .sort((a, b) => a.ordinal - b.ordinal);
  for (const step of candidates) {
    if (step.type === "synthesis") {
      const others = steps.filter((other) => other.stage_index === runningStageIndex && other.step_id !== step.step_id);
      if (!mergePending && others.every((other) => isDoneOrNoOp(other.status))) ready.push(step.step_id);
      continue;
    }
    if (step.depends_on.every((dependency) => satisfied(dependency))) ready.push(step.step_id);
  }
  return ready;
}
