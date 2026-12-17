import { describe, expect, it } from "vitest";
import { inputRefsFor, renderAttempts, renderTranscript, renderUpstream, runResultOf, type InputStep } from "./inputs.ts";

function step(id: string, partial: Partial<InputStep> = {}): InputStep {
  return { step_id: id, stage_index: 1, ordinal: 0, type: "task", status: "PENDING", depends_on: [], ...partial };
}

describe("inputRefsFor", () => {
  const plan = step("b.plan", { type: "plan", status: "DONE", ordinal: 1 });
  const a = step("b.a", { status: "DONE", ordinal: 2, depends_on: ["b.plan"] });
  const c = step("b.c", { status: "NO_OP", ordinal: 3 });
  const synthesis = step("b.synthesis", { type: "synthesis", ordinal: 4 });

  it("lists task, transcript, stages, plan, deps and attempts in order", () => {
    const refs = inputRefsFor({ step: a, stageSteps: [plan, a, c, synthesis], closedEarlierStages: ["intake"] });
    expect(refs).toEqual([
      { name: "task.md", ref: "task" },
      { name: "transcript.md", ref: "transcript" },
      { name: "stages/intake.md", ref: "stages/intake" },
      { name: "plan.md", ref: "plan" },
      { name: "deps/b.plan.md", ref: "deps/b.plan" },
      { name: "attempts.md", ref: "attempts" },
    ]);
  });

  it("gives a synthesis every other finished step", () => {
    expect(inputRefsFor({ step: synthesis, stageSteps: [plan, a, c, synthesis], closedEarlierStages: [] }).map((r) => r.ref)).toEqual([
      "task",
      "transcript",
      "plan",
      "deps/b.plan",
      "deps/b.a",
      "deps/b.c",
      "attempts",
    ]);
  });

  it("lists upstream after the task when the task depends on others", () => {
    expect(inputRefsFor({ step: plan, stageSteps: [plan], closedEarlierStages: [], hasUpstream: true }).map((r) => r.ref)).toEqual([
      "task",
      "upstream",
      "transcript",
      "attempts",
    ]);
  });

  it("omits plan for the plan step itself and when the plan is not DONE", () => {
    expect(inputRefsFor({ step: plan, stageSteps: [plan], closedEarlierStages: [] }).map((r) => r.ref)).toEqual(["task", "transcript", "attempts"]);
  });
});

describe("rendering", () => {
  it("renders each upstream task with its newest run and result", () => {
    const text = renderUpstream([
      { task_id: "t-1", content: "# Add the API\n\nbody", run: { run_id: "r-1", status: "DONE", result_md: "PR #4 open, not merged.\n" } },
      { task_id: "t-2", content: "plain title", run: null },
    ]);
    expect(text).toBe(
      "# Upstream tasks\n\n## Task `t-1` — Add the API\n\nRun `r-1` (DONE)\n\nPR #4 open, not merged.\n\n## Task `t-2` — plain title\n\n_No run._\n\n_No result._\n",
    );
    expect(renderUpstream([])).toBe("# Upstream tasks\n\n_None._\n");
  });

  it("takes a run's result from its last closed stage", () => {
    expect(
      runResultOf([
        { status: "PASS", result_md: "a" },
        { status: "RUNNING", result_md: null },
      ]),
    ).toBe("a");
    expect(
      runResultOf([
        { status: "PASS", result_md: "a" },
        { status: "FAILED", result_md: "blocked" },
      ]),
    ).toBe("blocked");
    expect(runResultOf([])).toBeNull();
  });

  it("renders the transcript with unanswered questions", () => {
    expect(renderTranscript([])).toBe("# Transcript\n\n_None._\n");
    expect(
      renderTranscript([
        { number: 1, step_id: "a.b", body: "Which?", answer: "This" },
        { number: 2, step_id: "a.c", body: "Why?", answer: null },
      ]),
    ).toBe("# Transcript\n\n## Question #1 — a.b\n\nWhich?\n\n### Answer\n\nThis\n\n## Question #2 — a.c\n\nWhy?\n\n### Answer\n\n_Not answered yet._\n");
  });

  it("puts the questions of earlier runs of the task first, then this run's", () => {
    const earlier = [
      { run_id: "r1", status: "FAILED" as const, entries: [{ number: 1, step_id: "a.b", body: "Which?", answer: "This" }] },
      { run_id: "r2", status: "CANCELLED" as const, entries: [] },
    ];
    expect(renderTranscript([], earlier)).toBe(
      "# Transcript\n\n# Earlier run r1 (FAILED)\n\n## Question #1 — a.b\n\nWhich?\n\n### Answer\n\nThis\n\n# This run\n\n_None._\n",
    );
    expect(renderTranscript([{ number: 2, step_id: "a.c", body: "Why?", answer: null }], earlier)).toBe(
      "# Transcript\n\n# Earlier run r1 (FAILED)\n\n## Question #1 — a.b\n\nWhich?\n\n### Answer\n\nThis\n\n" +
        "# This run\n\n## Question #2 — a.c\n\nWhy?\n\n### Answer\n\n_Not answered yet._\n",
    );
    expect(renderTranscript([], [earlier[1]!])).toBe("# Transcript\n\n_None._\n");
  });

  it("renders earlier attempts with causes and truncated details", () => {
    expect(renderAttempts([])).toBe("# Earlier attempts\n\n_None._\n");
    const text = renderAttempts([
      { status: "FAILED", cause: "TIMEOUT", detail: "x".repeat(2500), release: null },
      { status: "LEASE_LOST", cause: null, detail: null, release: null },
      { status: "CANCELLED", cause: null, detail: null, release: { by: "worker", reason: "no usable provider" } },
      { status: "CANCELLED", cause: null, detail: null, release: { by: "user", reason: null } },
    ]);
    expect(text).toBe(
      `# Earlier attempts\n\n- Attempt 1 — FAILED (TIMEOUT): ${"x".repeat(2000)}\n- Attempt 2 — LEASE_LOST: -\n` +
        "- Attempt 3 — CANCELLED (released by worker): no usable provider\n- Attempt 4 — CANCELLED (released by user): -\n",
    );
  });
});
