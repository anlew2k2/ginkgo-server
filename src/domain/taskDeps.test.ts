import { describe, expect, it } from "vitest";
import { ApiError } from "./errors.ts";
import { assertAcyclicTaskDeps, normalizeDependsOn } from "./taskDeps.ts";

const A = "11111111-1111-1111-1111-111111111111";
const B = "22222222-2222-2222-2222-222222222222";
const C = "33333333-3333-3333-3333-333333333333";

describe("normalizeDependsOn", () => {
  it("treats null and undefined as empty", () => {
    expect(normalizeDependsOn(null)).toEqual([]);
    expect(normalizeDependsOn(undefined)).toEqual([]);
  });

  it("dedupes, lowercases and rejects bad ids", () => {
    expect(normalizeDependsOn([A, A])).toEqual([A]);
    expect(normalizeDependsOn([A.toUpperCase()])).toEqual([A]);
    expect(() => normalizeDependsOn(["not-a-uuid"])).toThrow(ApiError);
  });
});

describe("assertAcyclicTaskDeps", () => {
  it("allows a linear chain", () => {
    const existing = new Map<string, string[]>([
      [A, []],
      [B, [A]],
    ]);
    expect(() => assertAcyclicTaskDeps(existing, C, [B])).not.toThrow();
  });

  it("rejects a cycle", () => {
    const existing = new Map<string, string[]>([
      [A, [B]],
      [B, []],
    ]);
    expect(() => assertAcyclicTaskDeps(existing, B, [A])).toThrow(/cycle/);
  });

  it("rejects self-dependency", () => {
    const existing = new Map<string, string[]>([[A, []]]);
    expect(() => assertAcyclicTaskDeps(existing, A, [A])).toThrow(/itself/);
  });
});
