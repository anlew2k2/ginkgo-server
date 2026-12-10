import { describe, expect, it } from "vitest";
import { readySteps, type GraphStep } from "./readiness.ts";

let ordinal = 0;
function step(id: string, partial: Partial<GraphStep> = {}): GraphStep {
  ordinal += 1;
  return {
    step_id: id,
    stage_index: 0,
    ordinal,
    type: "task",
    status: "PENDING",
    depends_on: [],
    merge_state: "NONE",
    resolves_step_id: null,
    ...partial,
  };
}

describe("readySteps", () => {
  it("readies steps whose dependencies are DONE or NO_OP without pending merges", () => {
    const steps = [
      step("s.plan", { type: "plan", status: "DONE" }),
      step("s.a", { depends_on: ["s.plan"] }),
      step("s.b", { depends_on: ["s.c"] }),
      step("s.c", { status: "DONE", merge_state: "PENDING" }),
      step("s.synthesis", { type: "synthesis" }),
    ];
    expect(readySteps(steps, 0)).toEqual(["s.a"]);
  });

  it("treats MERGED dependencies as satisfied and waits for synthesis until no merge is pending", () => {
    const merged = [step("s.c", { status: "DONE", merge_state: "MERGED" }), step("s.b", { depends_on: ["s.c"] }), step("s.syn", { type: "synthesis" })];
    expect(readySteps(merged, 0)).toEqual(["s.b"]);
    const allDone = [step("s.c", { status: "DONE", merge_state: "MERGED" }), step("s.syn", { type: "synthesis" })];
    expect(readySteps(allDone, 0)).toEqual(["s.syn"]);
    const pendingElsewhere = [...allDone, step("x.d", { stage_index: 1, status: "DONE", merge_state: "PENDING" })];
    expect(readySteps(pendingElsewhere, 0)).toEqual([]);
  });

  it("satisfies a conflicted dependency through its latest resolve step", () => {
    const base = [
      step("s.c", { status: "DONE", merge_state: "CONFLICT" }),
      step("s.c.resolve-1", { type: "resolve", status: "DONE", merge_state: "CONFLICT", resolves_step_id: "s.c" }),
      step("s.c.resolve-2", { type: "resolve", status: "DONE", merge_state: "PENDING", resolves_step_id: "s.c" }),
      step("s.dep", { depends_on: ["s.c"] }),
    ];
    expect(readySteps(base, 0)).toEqual([]);
    const merged = base.map((item) => (item.step_id === "s.c.resolve-2" ? { ...item, merge_state: "MERGED" as const } : item));
    expect(readySteps(merged, 0)).toEqual(["s.dep"]);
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
