import { describe, expect, it } from "vitest";
import { BREAKDOWN_GUIDE, breakdownGuide } from "./breakdown.ts";

function rule(size: "S" | "M" | "L" | "XL") {
  const found = BREAKDOWN_GUIDE.sizes.find((row) => row.size === size);
  if (!found) throw new Error(`missing size ${size}`);
  return found;
}

describe("breakdown guide (FD2 v2.0.0)", () => {
  it("is version 2.0.0 with the four sizes in order", () => {
    expect(breakdownGuide().version).toBe("2.0.0");
    expect(BREAKDOWN_GUIDE.sizes.map((row) => row.size)).toEqual(["S", "M", "L", "XL"]);
  });

  it("never splits S or M, and turns an M with a hard seam into L first", () => {
    expect(rule("S").client_action).toContain("Do not split.");
    expect(rule("M").client_action).toContain("Do not split.");
    expect(rule("M").client_action).toContain("hard seam");
    expect(rule("M").client_action).toContain("it is L");
  });

  it("splits one level at a time: L into 2-6 (max 8) M/S, XL into 2-8 L only", () => {
    expect(rule("L").client_action).toContain("Must split into 2-6 (at most 8) M/S tasks");
    expect(rule("L").client_action).toContain("critical path of at most 3");
    expect(rule("L").client_action).toContain("A single child is valid only for a small L branch of an XL tree.");
    expect(rule("XL").client_action).toContain("Must split into 2-8 L tasks, never straight into M/S");
    expect(rule("XL").client_action).toContain("never M/S lists, slices, schemas");
    expect(rule("XL").client_action).toContain("lazily");
    expect(BREAKDOWN_GUIDE.summary).toContain("never XL straight into M/S");
  });

  it("allows starting the whole DAG at once only for a fully split leaf DAG (D13)", () => {
    expect(BREAKDOWN_GUIDE.dependencies).toContain("only when it is a leaf DAG that is fully split");
    expect(BREAKDOWN_GUIDE.dependencies).toContain("Never start_task a task that depends on a task not yet through define");
    expect(BREAKDOWN_GUIDE.dependencies).not.toContain("start_task may be called on the whole DAG at once");
    for (const row of BREAKDOWN_GUIDE.sizes) expect(row.client_action).not.toContain("start_task the whole DAG at once");
  });
});
