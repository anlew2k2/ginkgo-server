import { describe, expect, it } from "vitest";
import { stageResultKind } from "./runGraph.ts";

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
