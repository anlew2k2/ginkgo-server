import { describe, expect, it } from "vitest";
import { checkCompletionShape, checkNodes } from "./completion.ts";
import { ApiError } from "./errors.ts";
import type { CompletionInput } from "./requests.ts";

const base: CompletionInput = {
  outcome: "DONE",
  failure: null,
  nodes: null,
  stage_result: null,
  workspace: null,
  git: null,
  usage: null,
  workflow_version: "v1.0.0",
  result_md: "",
};

function codeOf(fn: () => void): string | null {
  try {
    fn();
    return null;
  } catch (error) {
    return error instanceof ApiError ? error.code : "other";
  }
}

describe("checkCompletionShape", () => {
  it("requires failure exactly with FAILED", () => {
    expect(codeOf(() => checkCompletionShape({ ...base, outcome: "FAILED" }, { kind: "STEP", stepType: "task" }))).toBe("INVALID_REQUEST");
    expect(codeOf(() => checkCompletionShape({ ...base, failure: { cause: "GIT", detail: "" } }, { kind: "STEP", stepType: "task" }))).toBe("INVALID_REQUEST");
  });

  it("allows nodes only on plan or synthesis DONE and stage_result only on synthesis", () => {
    const node = { id: "a", content: "x", depends_on: [], writes_code: false, actions: [] };
    expect(codeOf(() => checkCompletionShape({ ...base, nodes: [node] }, { kind: "STEP", stepType: "task" }))).toBe("INVALID_REQUEST");
    expect(codeOf(() => checkCompletionShape({ ...base, nodes: [] }, { kind: "STEP", stepType: "plan" }))).toBeNull();
    expect(codeOf(() => checkCompletionShape({ ...base, stage_result: "PASS" }, { kind: "STEP", stepType: "plan" }))).toBe("INVALID_REQUEST");
    expect(codeOf(() => checkCompletionShape(base, { kind: "STEP", stepType: "synthesis" }))).toBe("INVALID_REQUEST");
    expect(codeOf(() => checkCompletionShape({ ...base, stage_result: "PASS", nodes: [node] }, { kind: "STEP", stepType: "synthesis" }))).toBe(
      "INVALID_REQUEST",
    );
    expect(codeOf(() => checkCompletionShape({ ...base, stage_result: "PASS" }, { kind: "STEP", stepType: "synthesis" }))).toBeNull();
  });

  it("limits MERGE completions", () => {
    expect(codeOf(() => checkCompletionShape({ ...base, outcome: "NO_OP" }, { kind: "MERGE", stepType: null }))).toBe("INVALID_REQUEST");
    expect(codeOf(() => checkCompletionShape({ ...base, stage_result: "PASS" }, { kind: "MERGE", stepType: null }))).toBe("INVALID_REQUEST");
    expect(codeOf(() => checkCompletionShape(base, { kind: "MERGE", stepType: null }))).toBeNull();
  });
});

function planNode(id: string, depends_on: string[] = []) {
  return { id, content: "c", depends_on, writes_code: false, actions: [] };
}

describe("checkNodes", () => {
  const context = {
    stageId: "build",
    synthesisLocalId: "synthesis",
    existingKeys: new Set(["build.plan", "build.synthesis", "build.x"]),
    stageSteps: [
      { local_id: "plan", type: "plan" as const },
      { local_id: "synthesis", type: "synthesis" as const },
      { local_id: "x", type: "task" as const },
    ],
  };

  it("rejects reserved ids, duplicates and bad dependencies with 400", () => {
    expect(codeOf(() => checkNodes([planNode("lock")], context))).toBe("INVALID_REQUEST");
    expect(codeOf(() => checkNodes([planNode("synthesis-2")], context))).toBe("INVALID_REQUEST");
    expect(codeOf(() => checkNodes([planNode("a"), planNode("a")], context))).toBe("INVALID_REQUEST");
    expect(codeOf(() => checkNodes([planNode("a", ["missing"])], context))).toBe("INVALID_REQUEST");
    expect(codeOf(() => checkNodes([planNode("a", ["synthesis"])], context))).toBe("INVALID_REQUEST");
  });

  it("rejects dependency cycles among new nodes with 400", () => {
    expect(codeOf(() => checkNodes([planNode("a", ["b"]), planNode("b", ["a"])], context))).toBe("INVALID_REQUEST");
    expect(codeOf(() => checkNodes([planNode("a", ["a"])], context))).toBe("INVALID_REQUEST");
    expect(codeOf(() => checkNodes([planNode("a", ["c"]), planNode("b", ["a"]), planNode("c", ["b", "plan"])], context))).toBe("INVALID_REQUEST");
  });

  it("rejects a collision with an existing key with 409 and accepts valid graphs", () => {
    expect(codeOf(() => checkNodes([planNode("x")], context))).toBe("INVALID_STATE");
    expect(codeOf(() => checkNodes([planNode("a", ["plan", "x", "b"]), planNode("b")], context))).toBeNull();
  });
});
