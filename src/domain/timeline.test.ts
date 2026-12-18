import { describe, expect, it } from "vitest";
import { formatTimelineCursor, nextTimelineCursor, parseTimelineCursor, projectRunEvent, timelineComplete, type StoredRunEvent } from "./timeline.ts";

const createdAt = new Date("2026-12-18T10:00:00.000Z");
const ATTEMPT = "6f1c1e8e-2b1c-4c55-9a43-0c3b2f6c1a10";

function stored(kind: string, payload: unknown): StoredRunEvent {
  return { event_id: "42", kind, created_at: createdAt, payload };
}

const NULLS = {
  summary: null,
  finished_early_at_stage: null,
  attempt_id: null,
  step_id: null,
  released_by: null,
  worker_name: null,
  reason: null,
};

describe("parseTimelineCursor", () => {
  it("reads both ids as decimal strings", () => {
    expect(parseTimelineCursor("t0.e0")).toEqual({ transitionId: "0", eventId: "0" });
    expect(parseTimelineCursor("t471.e12")).toEqual({ transitionId: "471", eventId: "12" });
    expect(parseTimelineCursor("t9223372036854775807.e1")).toEqual({ transitionId: "9223372036854775807", eventId: "1" });
  });

  it("keeps ids beyond the bigint range exactly (no float rounding)", () => {
    expect(parseTimelineCursor("t9999999999999999999.e9999999999999999999")).toEqual({
      transitionId: "9999999999999999999",
      eventId: "9999999999999999999",
    });
  });

  it("rejects anything outside t<id>.e<id>", () => {
    for (const text of ["", "t0", "e0.t0", "t01.e0", "t0.e-1", "t0.e0 ", "T0.E0", "t0.e0.x", "t1e2", "t00000000000000000000.e0", "t1.5.e0"]) {
      expect(() => parseTimelineCursor(text)).toThrow("is not a cursor");
    }
  });
});

describe("timeline cursor round trip", () => {
  // Representative decimal ids: small, around 32- and 53-bit limits, the bigint maximum and the largest 19-digit value.
  const IDS = [
    "0",
    "1",
    "9",
    "10",
    "99",
    "100",
    "2147483647",
    "2147483648",
    "9007199254740991",
    "9007199254740993",
    "9223372036854775806",
    "9223372036854775807",
    "9223372036854775808",
    "9999999999999999999",
  ];

  it("formats and parses every pair of representative ids back to the same text and the same ids", () => {
    let pairs = 0;
    for (const transitionId of IDS) {
      for (const eventId of IDS) {
        const text = `t${transitionId}.e${eventId}`;
        expect(parseTimelineCursor(text)).toEqual({ transitionId, eventId });
        expect(formatTimelineCursor(parseTimelineCursor(text))).toBe(text);
        expect(parseTimelineCursor(formatTimelineCursor({ transitionId, eventId }))).toEqual({ transitionId, eventId });
        pairs += 1;
      }
    }
    expect(pairs).toBe(IDS.length * IDS.length);
  });
});

describe("nextTimelineCursor and timelineComplete", () => {
  const after = { transitionId: "10", eventId: "3" };

  it("advances each array to its last returned id and keeps the cursor's id when an array is empty", () => {
    expect(nextTimelineCursor(after, "15", null)).toBe("t15.e3");
    expect(nextTimelineCursor(after, null, "7")).toBe("t10.e7");
    expect(nextTimelineCursor(after, null, null)).toBe("t10.e3");
    expect(nextTimelineCursor(after, "11", "4")).toBe("t11.e4");
  });

  it("is complete only when both arrays reached the watermark", () => {
    expect(timelineComplete({ transitionId: "15", eventId: "7" }, { transition_id: "15", event_id: "7" })).toBe(true);
    expect(timelineComplete({ transitionId: "14", eventId: "7" }, { transition_id: "15", event_id: "7" })).toBe(false);
    expect(timelineComplete({ transitionId: "15", eventId: "6" }, { transition_id: "15", event_id: "7" })).toBe(false);
    // Compared as integers, not as text: "9" < "10".
    expect(timelineComplete({ transitionId: "9", eventId: "0" }, { transition_id: "10", event_id: "0" })).toBe(false);
    expect(timelineComplete({ transitionId: "100", eventId: "0" }, { transition_id: "99", event_id: "0" })).toBe(true);
    expect(timelineComplete({ transitionId: "9999999999999999999", eventId: "9999999999999999999" }, { transition_id: "5", event_id: "0" })).toBe(true);
  });
});

describe("projectRunEvent", () => {
  it("maps a RUN_RELEASED by the worker", () => {
    expect(projectRunEvent(stored("RUN_RELEASED", { by: "worker", worker_name: "laptop", reason: "no usable provider" }))).toEqual({
      event_id: "42",
      kind: "RUN_RELEASED",
      created_at: "2026-12-18T10:00:00.000Z",
      ...NULLS,
      released_by: "worker",
      worker_name: "laptop",
      reason: "no usable provider",
    });
  });

  it("maps RUN_RELEASED by lease, hitl and user", () => {
    expect(projectRunEvent(stored("RUN_RELEASED", { by: "lease", worker_name: "w" }))).toMatchObject({ released_by: "lease", worker_name: "w", reason: null });
    expect(projectRunEvent(stored("RUN_RELEASED", { by: "hitl", worker_name: "" }))).toMatchObject({ released_by: "hitl", worker_name: "" });
    expect(projectRunEvent(stored("RUN_RELEASED", { by: "user" }))).toMatchObject({ released_by: "user", worker_name: null, reason: null });
    expect(projectRunEvent(stored("RUN_RELEASED", { by: "user", reason: "gone" }))).toMatchObject({ released_by: "user", reason: "gone" });
  });

  it("maps LEASE_LOST with its attempt and step", () => {
    expect(projectRunEvent(stored("LEASE_LOST", { attempt_id: ATTEMPT, step_id: "intake.plan" }))).toEqual({
      event_id: "42",
      kind: "LEASE_LOST",
      created_at: "2026-12-18T10:00:00.000Z",
      ...NULLS,
      attempt_id: ATTEMPT,
      step_id: "intake.plan",
    });
  });

  it("maps notifications with their summary and an early RUN_DONE with its stage", () => {
    expect(projectRunEvent(stored("QUESTION_OPENED", { summary: "Question #1 opened on only.synthesis" }))).toEqual({
      event_id: "42",
      kind: "QUESTION_OPENED",
      created_at: "2026-12-18T10:00:00.000Z",
      ...NULLS,
      summary: "Question #1 opened on only.synthesis",
    });
    expect(projectRunEvent(stored("RUN_DONE", { summary: "Run done", finished_early_at_stage: "intake" }))).toMatchObject({
      summary: "Run done",
      finished_early_at_stage: "intake",
    });
    expect(projectRunEvent(stored("RUN_FAILED", { summary: "Run failed" }))).toMatchObject({ summary: "Run failed", released_by: null });
    expect(projectRunEvent(stored("RUN_CANCELLED", {}))).toMatchObject({ kind: "RUN_CANCELLED", ...NULLS });
  });

  it("answers null for missing, mistyped or malformed payload values and ignores unknown keys", () => {
    const projected = projectRunEvent(
      stored("RUN_RELEASED", {
        by: "robot",
        worker_name: 7,
        reason: null,
        attempt_id: "not-a-uuid",
        step_id: "Intake.plan",
        summary: ["x"],
        finished_early_at_stage: "Not A Stage",
        extra: "ignored",
      }),
    );
    expect(projected).toEqual({ event_id: "42", kind: "RUN_RELEASED", created_at: "2026-12-18T10:00:00.000Z", ...NULLS });
    expect(projectRunEvent(stored("RUN_DONE", null))).toMatchObject(NULLS);
    expect(projectRunEvent(stored("RUN_DONE", "text"))).toMatchObject(NULLS);
  });

  it("only RUN_RELEASED carries released_by", () => {
    expect(projectRunEvent(stored("LEASE_LOST", { by: "lease" }))).toMatchObject({ released_by: null });
  });

  it("cuts text longer than the contract allows, by code point", () => {
    const projected = projectRunEvent(
      stored("RUN_RELEASED", { by: "worker", worker_name: "é".repeat(201), reason: "🙂".repeat(2001), summary: "s".repeat(501) }),
    );
    expect(Array.from(projected.worker_name ?? "")).toHaveLength(200);
    expect(Array.from(projected.reason ?? "")).toHaveLength(2000);
    expect(projected.reason?.endsWith("🙂")).toBe(true);
    expect(projected.summary).toHaveLength(500);
  });

  it("rejects an unknown stored kind", () => {
    expect(() => projectRunEvent(stored("SOMETHING_ELSE", {}))).toThrow("unknown kind");
  });
});
