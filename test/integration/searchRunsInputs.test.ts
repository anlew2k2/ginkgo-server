// API 3.4 searchRuns inputs (protocol §14): timestamp filters compared at microsecond precision, canonical cursors,
// 400 before anything expires, and lazy expiry of the caller's lapsed leases and holds only.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { actors, claimStep, startTask, type Actors } from "../helpers/flow.ts";
import { createHarness, type Harness } from "../helpers/harness.ts";
import { attemptStatus, cursorOf, holderOf, lapsedHold, must } from "../helpers/monitoring.ts";

const runIdsOf = (body: { runs: Array<{ run_id: string }> }): string[] => body.runs.map((run) => run.run_id);

/** A variant of a canonical base64url text that decodes to the same bytes, when its last character has spare bits. */
function sameBytesVariant(text: string): string {
  const bytes = Buffer.from(text, "base64url");
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  for (const char of alphabet) {
    const variant = `${text.slice(0, -1)}${char}`;
    if (variant !== text && Buffer.from(variant, "base64url").equals(bytes)) return variant;
  }
  throw new Error("the cursor has no spare bits to vary");
}

describe("searchRuns timestamps at microsecond precision (AC1, AC2)", () => {
  let h: Harness;
  let a: Actors;
  let early: string;
  let late: string;

  const runIds = async (query: string): Promise<string[]> => {
    const reply = await h.call("GET", `/runs?${query}`, { token: a.user.token });
    expect({ query, status: reply.status }).toEqual({ query, status: 200 });
    return runIdsOf(reply.body);
  };

  beforeAll(async () => {
    h = await createHarness();
    a = await actors(h, "precise");
    early = (await startTask(h, a.user.token, "simple")).runId;
    late = (await startTask(h, a.user.token, "simple")).runId;
    // Fixture: start and status times with a nonzero sub-millisecond part.
    await h.db.sql`update runs set started_at = '2026-03-01T10:00:00.123456Z' where run_id = ${early}`;
    await h.db.sql`update runs set started_at = '2026-03-01T10:00:00.123789Z' where run_id = ${late}`;
    await h.db.sql`update transitions set at = '2026-03-01T11:00:00.000250Z' where run_id = ${early} and entity_kind = 'run'`;
    await h.db.sql`update transitions set at = '2026-03-01T11:00:00.000750Z' where run_id = ${late} and entity_kind = 'run'`;
  });
  afterAll(async () => {
    await h.close();
  });

  it("returns started_at and status_since with microseconds", async () => {
    const reply = await h.call("GET", "/runs", { token: a.user.token });
    expect(reply.body.runs.map((run: { run_id: string; started_at: string; status_since: string }) => [run.run_id, run.started_at, run.status_since])).toEqual([
      [late, "2026-03-01T10:00:00.123789Z", "2026-03-01T11:00:00.000750Z"],
      [early, "2026-03-01T10:00:00.123456Z", "2026-03-01T11:00:00.000250Z"],
    ]);
  });

  it("a returned timestamp used as a strict bound excludes its own run", async () => {
    const reply = await h.call("GET", "/runs", { token: a.user.token });
    const [lateItem, earlyItem] = reply.body.runs;
    expect(await runIds(`started_after=${encodeURIComponent(earlyItem.started_at)}`)).toEqual([late]);
    expect(await runIds(`started_before=${encodeURIComponent(lateItem.started_at)}`)).toEqual([early]);
    expect(await runIds(`started_after=${encodeURIComponent(lateItem.started_at)}`)).toEqual([]);
    expect(await runIds(`status_changed_after=${encodeURIComponent(earlyItem.status_since)}`)).toEqual([late]);
    expect(await runIds(`status_changed_after=${encodeURIComponent(lateItem.status_since)}`)).toEqual([]);
  });

  it("compares a filter with an offset at the same instant in UTC, including offsets PostgreSQL would not parse", async () => {
    expect(await runIds(`started_after=${encodeURIComponent("2026-03-01T12:00:00.123455+02:00")}`)).toEqual([late, early]);
    expect(await runIds(`started_after=${encodeURIComponent("2026-03-01T12:00:00.123456+02:00")}`)).toEqual([late]);
    expect(await runIds(`started_before=${encodeURIComponent("2026-03-01T05:30:00.123790-04:30")}`)).toEqual([late, early]);
    expect(await runIds(`started_after=${encodeURIComponent("2026-03-02T03:00:00.123456+17:00")}`)).toEqual([late]);
    expect(await runIds(`started_after=${encodeURIComponent("2026-03-01 10:00:00.123456Z")}`)).toEqual([late]);
  });

  it("answers 400 to timestamps outside what it can compare exactly", async () => {
    const bad = [
      "0000-01-01T00:00:00Z",
      "0001-01-01T00:00:00+01:00",
      "2026-12-31T23:59:60Z",
      "2026-01-01T00:00:00.1234567Z",
      "2026-02-30T00:00:00Z",
      "2026-01-01T00:00:00+24:00",
      "2026-01-01T00:00:00+02:60",
      "yesterday",
      "",
    ];
    for (const value of bad) {
      for (const name of ["started_after", "started_before", "status_changed_after"]) {
        const reply = await h.call("GET", `/runs?${name}=${encodeURIComponent(value)}`, { token: a.user.token });
        expect({ name, value, status: reply.status, code: reply.body.error?.code }).toEqual({ name, value, status: 400, code: "INVALID_REQUEST" });
      }
    }
  });
});

describe("searchRuns status_changed_after boundary (AC2)", () => {
  let h: Harness;

  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => {
    await h.close();
  });

  it("keeps runs whose status changed strictly after the bound, at a controlled boundary", async () => {
    const a = await actors(h, "boundary");
    const kept = (await startTask(h, a.user.token, "simple")).runId;
    const cancelled = await startTask(h, a.user.token, "simple");
    must(await h.call("POST", `/tasks/${cancelled.taskId}/cancel`, { token: a.user.token }), 200, "cancel");
    // Fixture: the latest run transitions at known microseconds, one microsecond apart.
    await h.db.sql`update transitions set at = '2026-04-01T00:00:00.000100Z' where run_id = ${kept} and entity_kind = 'run'`;
    await h.db.sql`update transitions set at = '2026-04-01T00:00:00.000050Z' where run_id = ${cancelled.runId} and entity_kind = 'run'`;
    await h.db.sql`update transitions set at = '2026-04-01T00:00:00.000101Z'
      where transition_id = (select max(transition_id) from transitions where run_id = ${cancelled.runId} and entity_kind = 'run')`;
    const after = async (bound: string): Promise<string[]> =>
      runIdsOf(must(await h.call("GET", `/runs?status_changed_after=${encodeURIComponent(bound)}`, { token: a.user.token }), 200, bound).body);
    expect(await after("2026-04-01T00:00:00.000101Z")).toEqual([]);
    expect(await after("2026-04-01T00:00:00.000100Z")).toEqual([cancelled.runId]);
    expect(await after("2026-04-01T00:00:00.000099Z")).toEqual([cancelled.runId, kept]);
  });
});

describe("searchRuns rejects malformed input before anything expires (AC2, AC4)", () => {
  let h: Harness;
  let a: Actors;
  let lapsedAttempt: string;
  let validCursor: string;

  beforeAll(async () => {
    h = await createHarness();
    a = await actors(h, "strict");
    for (let index = 0; index < 2; index += 1) await startTask(h, a.user.token, "simple");
    validCursor = must(await h.call("GET", "/runs?limit=1", { token: a.user.token }), 200, "page").body.next_cursor;
    lapsedAttempt = (await claimStep(h, a.worker.token, "intake.plan")).attempt_id;
    await h.expireLease(lapsedAttempt);
  });
  afterAll(async () => {
    await h.close();
  });

  it("answers 400 to malformed filters, limits and cursors and leaves the lapsed lease alone", async () => {
    const payload = Buffer.from(validCursor, "base64url").toString("utf8");
    const [micros = "", runId = ""] = payload.split(":");
    expect(cursorOf(payload)).toBe(validCursor);
    const bad = [
      "status=FOO",
      "status=",
      "status=RUNNING,",
      "status=,RUNNING",
      "status=running",
      "status=RUNNING;DONE",
      "status=TODO",
      "workflow=Quick",
      "workflow_version=1.0.0",
      "latest_only=yes",
      "latest_only=",
      "limit=0",
      "limit=101",
      "limit=abc",
      "limit=0100",
      "cursor=",
      "cursor=garbage",
      `cursor=${"a".repeat(201)}`,
      "cursor=%00",
      `cursor=${encodeURIComponent(`${validCursor.slice(0, 8)} ${validCursor.slice(8)}`)}`,
      `cursor=${encodeURIComponent(`${validCursor.slice(0, 8)}\n${validCursor.slice(8)}`)}`,
      `cursor=${encodeURIComponent(`${validCursor}=`)}`,
      `cursor=${encodeURIComponent(Buffer.from(payload, "utf8").toString("base64"))}`,
      `cursor=${encodeURIComponent(sameBytesVariant(validCursor))}`,
      `cursor=${cursorOf(`${micros}:${runId.toUpperCase()}`)}`,
      `cursor=${cursorOf(`0${micros}:${runId}`)}`,
      `cursor=${cursorOf(`${payload}\n`)}`,
      `cursor=${cursorOf(`1:${"-".repeat(36)}`)}`,
      `cursor=${cursorOf(`${"9".repeat(19)}:${runId}`)}`,
    ];
    for (const query of bad) {
      const reply = await h.call("GET", `/runs?${query}`, { token: a.user.token });
      expect({ query, status: reply.status, code: reply.body.error?.code }).toEqual({ query, status: 400, code: "INVALID_REQUEST" });
    }
    expect(await attemptStatus(h, lapsedAttempt)).toBe("RUNNING");
    expect(must(await h.call("GET", `/runs?cursor=${encodeURIComponent(validCursor)}`, { token: a.user.token }), 200, "valid").body.runs).toHaveLength(1);
    expect(await attemptStatus(h, lapsedAttempt)).toBe("LEASE_LOST");
  });
});

describe("searchRuns expiry (AC4)", () => {
  let h: Harness;

  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => {
    await h.close();
  });

  it("expires the caller's lapsed lease before reading and leaves another user's lapsed lease alone", async () => {
    const alice = await actors(h, "alice");
    const bob = await actors(h, "bob");
    const mine = await startTask(h, alice.user.token, "quick");
    const myAttempt = (await claimStep(h, alice.worker.token, "only.synthesis")).attempt_id;
    await startTask(h, bob.user.token, "quick");
    const bobAttempt = (await claimStep(h, bob.worker.token, "only.synthesis")).attempt_id;
    await h.expireLease(myAttempt);
    await h.expireLease(bobAttempt);

    const reply = await h.call("GET", "/runs", { token: alice.user.token });
    expect(reply.status).toBe(200);
    expect(await attemptStatus(h, myAttempt)).toBe("LEASE_LOST");
    expect(await attemptStatus(h, bobAttempt)).toBe("RUNNING");
    const item = reply.body.runs.find((run: { run_id: string }) => run.run_id === mine.runId);
    expect(item.running_attempt).toBeNull();
    expect(item.ready_step_count).toBe(1);
  });

  it("clears the caller's lapsed hold of a run with no running attempt and leaves another user's lapsed hold alone", async () => {
    const carol = await actors(h, "carol");
    const dave = await actors(h, "dave");
    const mine = await startTask(h, carol.user.token, "simple");
    const theirs = await startTask(h, dave.user.token, "simple");
    await lapsedHold(h, mine.runId, carol.worker.workerId);
    await lapsedHold(h, theirs.runId, dave.worker.workerId);

    const reply = await h.call("GET", "/runs", { token: carol.user.token });
    expect(reply.status).toBe(200);
    expect(reply.body.runs.find((run: { run_id: string }) => run.run_id === mine.runId)).toMatchObject({ worker: null, hold_expires_at: null });
    expect(await holderOf(h, mine.runId)).toBeNull();
    expect(await holderOf(h, theirs.runId)).toBe(dave.worker.workerId);
  });
});
