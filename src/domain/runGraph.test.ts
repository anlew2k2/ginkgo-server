import { describe, expect, it } from "vitest";
import { attemptNumbers, originStepIds, resultAttemptIds, stageResultKind, type GraphAttempt, type GraphStep } from "./runGraph.ts";

const at = (seconds: number): Date => new Date(Date.UTC(2026, 11, 18, 10, 0, seconds));

function attempt(id: string, stepId: string, status: GraphAttempt["status"], started: number, finished: number | null = null): GraphAttempt {
  return { attempt_id: id, step_id: stepId, status, started_at: at(started), finished_at: finished === null ? null : at(finished) };
}

function step(id: string, partial: Partial<GraphStep>): GraphStep {
  return { step_id: id, stage_index: 0, type: "task", source: "DECLARED", status: "PENDING", created_at: at(0), updated_at: at(0), ...partial };
}

describe("stageResultKind", () => {
  it("maps status and stored result", () => {
    expect(stageResultKind({ status: "PASS", result_md: "r" })).toBe("synthesis");
    expect(stageResultKind({ status: "NO_OP", result_md: null })).toBe("synthesis");
    expect(stageResultKind({ status: "FAILED", result_md: "report" })).toBe("blocked_report");
    expect(stageResultKind({ status: "FAILED", result_md: null })).toBe("none");
    expect(stageResultKind({ status: "RUNNING", result_md: null })).toBe("none");
    expect(stageResultKind({ status: "CANCELLED", result_md: null })).toBe("none");
  });
});

describe("attemptNumbers", () => {
  it("numbers attempts per step by start time, then id", () => {
    const numbers = attemptNumbers([
      attempt("c", "s.a", "DONE", 30),
      attempt("b", "s.a", "FAILED", 10),
      attempt("z", "s.b", "DONE", 10),
      attempt("a", "s.a", "LEASE_LOST", 10),
    ]);
    expect(Object.fromEntries(numbers)).toEqual({ a: 1, b: 2, c: 3, z: 1 });
  });
});

describe("resultAttemptIds", () => {
  it("picks the newest DONE or NO_OP attempt of each step", () => {
    const ids = resultAttemptIds([
      attempt("old", "s.a", "DONE", 1, 5),
      attempt("new", "s.a", "NO_OP", 2, 9),
      attempt("failed", "s.a", "FAILED", 3, 12),
      attempt("running", "s.b", "RUNNING", 4),
    ]);
    expect(Object.fromEntries(ids)).toEqual({ "s.a": "new" });
  });
});

describe("originStepIds", () => {
  it("resolves DECLARED, PLAN and REPLAN origins within the stage", () => {
    const steps = [
      step("i.plan", { type: "plan", status: "DONE", updated_at: at(5) }),
      step("i.a", { source: "PLAN", created_at: at(5) }),
      step("i.synthesis", { type: "synthesis", status: "DONE", updated_at: at(20) }),
      step("i.x", { source: "REPLAN", created_at: at(20) }),
      step("i.synthesis-1", { type: "synthesis", source: "REPLAN", status: "DONE", created_at: at(20), updated_at: at(40) }),
      step("i.y", { source: "REPLAN", created_at: at(41) }),
      step("i.synthesis-2", { type: "synthesis", source: "REPLAN", status: "READY", created_at: at(41), updated_at: at(50) }),
      step("b.plan", { type: "plan", stage_index: 1 }),
      step("b.n", { source: "PLAN", stage_index: 1 }),
    ];
    expect(Object.fromEntries(originStepIds(steps))).toEqual({
      "i.plan": null,
      "i.a": "i.plan",
      "i.synthesis": null,
      "i.x": "i.synthesis",
      "i.synthesis-1": "i.synthesis",
      "i.y": "i.synthesis-1",
      "i.synthesis-2": "i.synthesis-1",
      "b.plan": null,
      "b.n": "b.plan",
    });
  });

  it("takes only a DONE synthesis as a REPLAN origin, even when a newer synthesis is READY", () => {
    const steps = [
      step("i.synthesis", { type: "synthesis", status: "DONE", updated_at: at(20) }),
      step("i.synthesis-1", { type: "synthesis", source: "REPLAN", status: "READY", created_at: at(20), updated_at: at(21) }),
      step("i.y", { source: "REPLAN", created_at: at(22) }),
    ];
    expect(originStepIds(steps).get("i.y")).toBe("i.synthesis");
  });
});
