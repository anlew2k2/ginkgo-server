import { describe, expect, it } from "vitest";
import { nodesOnCycles } from "./toposort.ts";

describe("nodesOnCycles", () => {
  it("is empty for a DAG and ignores edges leaving the graph", () => {
    expect(
      nodesOnCycles(
        new Map([
          ["a", ["b", "outside"]],
          ["b", []],
          ["c", ["a", "b"]],
        ]),
      ),
    ).toEqual([]);
  });

  it("reports cycles, self loops and their dependents", () => {
    expect(
      nodesOnCycles(
        new Map([
          ["a", ["b"]],
          ["b", ["a"]],
          ["c", ["a"]],
          ["d", []],
        ]),
      ),
    ).toEqual(["a", "b", "c"]);
    expect(nodesOnCycles(new Map([["a", ["a"]]]))).toEqual(["a"]);
  });
});
