import { describe, expect, it } from "vitest";
import { readySteps, type GraphStep } from "./readiness.ts";

let ordinal = 0;
function step(id: string, partial: Partial<GraphStep> = {}): GraphStep {
  ordinal += 1;
  return { step_id: id, stage_index: 0, ordinal, type: "task", status: "PENDING", depends_on: [], ...partial };
}

describe("readySteps", () => {
  it("readies steps whose dependencies are DONE or NO_OP", () => {
    const steps = [
      step("s.plan", { type: "plan", status: "DONE" }),
      step("s.a", { depends_on: ["s.plan"] }),
      step("s.b", { depends_on: ["s.c"] }),
      step("s.c", { status: "RUNNING" }),
      step("s.d", { depends_on: ["s.e"] }),
      step("s.e", { status: "NO_OP" }),
      step("s.synthesis", { type: "synthesis" }),
    ];
    expect(readySteps(steps, 0)).toEqual(["s.a", "s.d"]);
  });

  it("readies a synthesis once every other step of its stage is DONE or NO_OP", () => {
    const waiting = [step("s.c", { status: "DONE" }), step("s.d", { status: "WAITING_FOR_HITL" }), step("s.syn", { type: "synthesis" })];
    expect(readySteps(waiting, 0)).toEqual([]);
    const allDone = [step("s.c", { status: "DONE" }), step("s.d", { status: "NO_OP" }), step("s.syn", { type: "synthesis" })];
    expect(readySteps(allDone, 0)).toEqual(["s.syn"]);
  });

  it("only considers the running stage and never readies on cycles or unknown dependencies", () => {
    const steps = [
      step("s.a", { depends_on: ["s.b"] }),
      step("s.b", { depends_on: ["s.a"] }),
      step("s.x", { depends_on: ["s.missing"] }),
      step("t.y", { stage_index: 1 }),
    ];
    expect(readySteps(steps, 0)).toEqual([]);
    expect(readySteps(steps, 1)).toEqual(["t.y"]);
  });
});
