// Readiness (protocol §6): which PENDING steps of the RUNNING stage become READY. Several steps may be READY at once;
// the claim still runs one step of a run at a time (NG3).
import type { StepStatus, StepType } from "./vocabulary.ts";

export interface GraphStep {
  step_id: string;
  stage_index: number;
  ordinal: number;
  type: StepType;
  status: StepStatus;
  depends_on: readonly string[];
}

function isDoneOrNoOp(status: StepStatus): boolean {
  return status === "DONE" || status === "NO_OP";
}

/** Step ids to move from PENDING to READY, in ordinal order. Unknown dependencies are never satisfied. */
export function readySteps(steps: readonly GraphStep[], runningStageIndex: number): string[] {
  const byId = new Map(steps.map((step) => [step.step_id, step]));
  const satisfied = (stepId: string): boolean => {
    const step = byId.get(stepId);
    return step !== undefined && isDoneOrNoOp(step.status);
  };
  const ready: string[] = [];
  const candidates = steps.filter((step) => step.stage_index === runningStageIndex && step.status === "PENDING").toSorted((a, b) => a.ordinal - b.ordinal);
  for (const step of candidates) {
    if (step.type === "synthesis") {
      const others = steps.filter((other) => other.stage_index === runningStageIndex && other.step_id !== step.step_id);
      if (others.every((other) => isDoneOrNoOp(other.status))) ready.push(step.step_id);
      continue;
    }
    if (step.depends_on.every((dependency) => satisfied(dependency))) ready.push(step.step_id);
  }
  return ready;
}
