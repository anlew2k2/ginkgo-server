import { describe, expect, it } from "vitest";
import { checkCompletionShape, checkNodes } from "./completion.ts";
import { ApiError } from "./errors.ts";
import type { CompletionInput } from "./requests.ts";

const base: CompletionInput = {
  outcome: "DONE",
  failure: null,
  nodes: null,
  stage_result: null,
  finish_run: false,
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
    expect(codeOf(() => checkCompletionShape({ ...base, outcome: "FAILED" }, "task"))).toBe("INVALID_REQUEST");
    expect(codeOf(() => checkCompletionShape({ ...base, failure: { cause: "HARNESS", detail: "" } }, "task"))).toBe("INVALID_REQUEST");
  });

  it("allows nodes only on plan or synthesis DONE and stage_result only on synthesis", () => {
    const node = { id: "a", content: "x", depends_on: [], actions: [] };
    expect(codeOf(() => checkCompletionShape({ ...base, nodes: [node] }, "task"))).toBe("INVALID_REQUEST");
    expect(codeOf(() => checkCompletionShape({ ...base, nodes: [] }, "plan"))).toBeNull();
    expect(codeOf(() => checkCompletionShape({ ...base, stage_result: "PASS" }, "plan"))).toBe("INVALID_REQUEST");
    expect(codeOf(() => checkCompletionShape(base, "synthesis"))).toBe("INVALID_REQUEST");
    expect(codeOf(() => checkCompletionShape({ ...base, stage_result: "PASS", nodes: [node] }, "synthesis"))).toBe("INVALID_REQUEST");
    expect(codeOf(() => checkCompletionShape({ ...base, stage_result: "PASS" }, "synthesis"))).toBeNull();
  });
});

function planNode(id: string, depends_on: string[] = []) {
  return { id, content: "c", depends_on, actions: [] };
}

describe("finish_run", () => {
  it("is accepted only on a synthesis DONE with stage_result", () => {
    const finishing = { ...base, finish_run: true };
    expect(codeOf(() => checkCompletionShape({ ...finishing, stage_result: "PASS" }, "synthesis"))).toBeNull();
    expect(codeOf(() => checkCompletionShape({ ...finishing, stage_result: "NO_OP" }, "synthesis"))).toBeNull();
    expect(codeOf(() => checkCompletionShape({ ...finishing, nodes: [{ id: "a", content: "x", depends_on: [], actions: [] }] }, "synthesis"))).toBe(
      "INVALID_REQUEST",
    );
    expect(codeOf(() => checkCompletionShape({ ...finishing, outcome: "NO_OP" }, "synthesis"))).toBe("INVALID_REQUEST");
    expect(codeOf(() => checkCompletionShape(finishing, "task"))).toBe("INVALID_REQUEST");
    expect(codeOf(() => checkCompletionShape({ ...finishing, nodes: [] }, "plan"))).toBe("INVALID_REQUEST");
  });
});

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
