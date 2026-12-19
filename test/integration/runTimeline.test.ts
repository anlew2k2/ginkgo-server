// getRunTimeline (protocol §14): transitions and events of one run after a timeline cursor, in one snapshot with the
// run's watermark, page by page until complete; REST and MCP.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { actors, claimStep, complete, done, releaseAttempt, releaseRun, startTask, type Actors } from "../helpers/flow.ts";
import { createHarness, type CallResult, type Harness } from "../helpers/harness.ts";
import { callTool } from "../helpers/mcp.ts";

describe("getRunTimeline", () => {
  let h: Harness;
  let a: Actors;
  let users = 0;
  beforeAll(async () => {
    h = await createHarness();
  });
  beforeEach(async () => {
    users += 1;
    a = await actors(h, `timeline-${users}`);
  });
  afterAll(async () => {
    await h.close();
  });

  async function storedIds(runId: string): Promise<{ transitions: string[]; events: string[] }> {
    const transitions = await h.db.sql`select transition_id::text as id from transitions where run_id = ${runId} order by transition_id`;
    const events = await h.db.sql`select event_id::text as id from events where run_id = ${runId} order by event_id`;
    return { transitions: transitions.map((row) => String(row["id"])), events: events.map((row) => String(row["id"])) };
  }

  async function maxIds(runId: string): Promise<{ transition_id: string; event_id: string }> {
    const ids = await storedIds(runId);
    return { transition_id: ids.transitions.at(-1) ?? "0", event_id: ids.events.at(-1) ?? "0" };
  }

  async function page(runId: string, query: string): Promise<CallResult> {
    return h.call("GET", `/runs/${runId}/timeline${query}`, { token: a.user.token });
  }

  /** A run of the simple workflow with a counted failure, a plan, a worker release and a user release. */
  async function busyRun(): Promise<string> {
    const { runId } = await startTask(h, a.user.token);
    const failed = await claimStep(h, a.worker.token, "intake.plan");
    await complete(h, a.worker.token, failed.attempt_id, { outcome: "FAILED", failure: { cause: "PROVIDER", detail: "rate limited" } });
    const released = await claimStep(h, a.worker.token, "intake.plan");
    expect((await releaseAttempt(h, a.worker.token, released.attempt_id, "no usable provider")).status).toBe(200);
    const plan = await claimStep(h, a.worker.token, "intake.plan");
    await done(h, a.worker.token, plan.attempt_id, { nodes: [{ id: "a", content: "do a" }] });
    await claimStep(h, a.worker.token, "intake.check");
    expect((await releaseRun(h, a.user.token, runId, { reason: "worker is gone" })).status).toBe(200);
    return runId;
  }

  it("pages through every transition and event exactly once, in id order, each page within limit and at its watermark", async () => {
    const runId = await busyRun();
    const stored = await storedIds(runId);
    expect(stored.transitions.length).toBeGreaterThan(10);
    expect(stored.events.length).toBeGreaterThanOrEqual(2);

    const seen = { transitions: [] as string[], events: [] as string[] };
    let cursor = "t0.e0";
    let pages = 0;
    for (;;) {
      const reply = await page(runId, `?after=${cursor}&limit=3`);
      expect(reply.status).toBe(200);
      pages += 1;
      expect(reply.body.transitions.length).toBeLessThanOrEqual(3);
      expect(reply.body.events.length).toBeLessThanOrEqual(3);
      expect(reply.body.watermark).toEqual(await maxIds(runId));
      expect(reply.body.run_id).toBe(runId);
      seen.transitions.push(...reply.body.transitions.map((row: { transition_id: string }) => row.transition_id));
      seen.events.push(...reply.body.events.map((row: { event_id: string }) => row.event_id));
      cursor = reply.body.next_cursor;
      if (reply.body.complete === true) break;
      expect(pages).toBeLessThan(50);
    }
    expect(pages).toBe(Math.ceil(stored.transitions.length / 3));
    expect(seen).toEqual(stored);
    expect(cursor).toBe(`t${stored.transitions.at(-1)}.e${stored.events.at(-1)}`);
  });

  it("without parameters answers the whole small run in one complete page, matching the stored rows", async () => {
    const runId = await busyRun();
    const reply = await page(runId, "");
    expect(reply.status).toBe(200);
    expect(reply.body.complete).toBe(true);
    const stored = await storedIds(runId);
    expect(reply.body.transitions.map((row: { transition_id: string }) => row.transition_id)).toEqual(stored.transitions);
    expect(reply.body.events.map((row: { event_id: string }) => row.event_id)).toEqual(stored.events);
    const rows = await h.db.sql`select entity_kind, entity_id, from_status, to_status, cause from transitions
      where run_id = ${runId} order by transition_id limit 1`;
    expect(reply.body.transitions[0]).toMatchObject({
      entity_kind: rows[0]?.["entity_kind"],
      entity_id: rows[0]?.["entity_id"],
      from_status: rows[0]?.["from_status"],
      to_status: rows[0]?.["to_status"],
      cause: rows[0]?.["cause"],
    });
    const run = await h.call("GET", `/runs/${runId}`, { token: a.user.token });
    expect(reply.body.run_status).toBe(run.body.status);
    expect(reply.body.watermark).toEqual(run.body.watermark);
    expect(Date.parse(reply.body.as_of)).toBeLessThanOrEqual(Date.parse(run.body.as_of));
  });

  it("projects the stored events: worker and user releases, a lapsed lease, a question and the end of the run", async () => {
    const runId = await busyRun();
    const reply = await page(runId, "");
    const releases = reply.body.events.filter((event: { kind: string }) => event.kind === "RUN_RELEASED");
    expect(releases).toEqual([
      expect.objectContaining({ released_by: "worker", worker_name: `timeline-${users}-worker`, reason: "no usable provider" }),
      expect.objectContaining({ released_by: "user", reason: "worker is gone", worker_name: null, attempt_id: null, step_id: null, summary: null }),
    ]);

    // A second user and worker, so claims never pick the released run above.
    const c = await actors(h, `timeline-c-${users}`);
    const quick = await startTask(h, c.user.token, "quick");
    const lapsed = await claimStep(h, c.worker.token, "only.synthesis");
    await h.expireLease(lapsed.attempt_id);
    const question = await claimStep(h, c.worker.token, "only.synthesis");
    await complete(h, c.worker.token, question.attempt_id, { outcome: "NEEDS_HUMAN", result_md: "Which one?" });
    const events = (await h.call("GET", `/runs/${quick.runId}/timeline`, { token: c.user.token })).body.events;
    expect(events.map((event: { kind: string }) => event.kind)).toEqual(["LEASE_LOST", "QUESTION_OPENED", "RUN_RELEASED"]);
    expect(events[0]).toMatchObject({ attempt_id: lapsed.attempt_id, step_id: "only.synthesis", released_by: null, summary: null });
    expect(events[1]).toMatchObject({ attempt_id: null, step_id: null, released_by: null, summary: expect.stringContaining("Question #1") });
    expect(events[2]).toMatchObject({ released_by: "hitl", worker_name: `timeline-c-${users}-worker` });

    const d = await actors(h, `timeline-d-${users}`);
    const finished = await startTask(h, d.user.token, "quick");
    await done(h, d.worker.token, (await claimStep(h, d.worker.token, "only.synthesis")).attempt_id, { stage_result: "PASS" });
    const runDone = (await h.call("GET", `/runs/${finished.runId}/timeline`, { token: d.user.token })).body.events;
    expect(runDone).toEqual([expect.objectContaining({ kind: "RUN_DONE", summary: expect.any(String), finished_early_at_stage: null })]);
  });

  it("caps each array at limit and stays incomplete while events remain after the transitions caught up", async () => {
    const { runId } = await startTask(h, a.user.token, "quick");
    // More events than transitions: nine releases seeded in this file's own database.
    await h.db.sql`insert into events (run_id, kind, payload)
      select ${runId}, 'RUN_RELEASED', jsonb_build_object('by', 'user', 'reason', 'r' || n) from generate_series(1, 9) as n`;
    const stored = await storedIds(runId);
    expect(stored.events).toHaveLength(9);
    expect(stored.transitions.length).toBeLessThan(9);

    const seen = { transitions: [] as string[], events: [] as string[] };
    let cursor = "t0.e0";
    let incompleteWithoutTransitions = 0;
    for (let pages = 1; ; pages += 1) {
      const reply = await page(runId, `?after=${cursor}&limit=2`);
      expect(reply.body.transitions.length).toBeLessThanOrEqual(2);
      expect(reply.body.events).toHaveLength(Math.min(2, stored.events.length - seen.events.length));
      if (reply.body.transitions.length === 0 && reply.body.complete === false) incompleteWithoutTransitions += 1;
      seen.transitions.push(...reply.body.transitions.map((row: { transition_id: string }) => row.transition_id));
      seen.events.push(...reply.body.events.map((row: { event_id: string }) => row.event_id));
      cursor = reply.body.next_cursor;
      if (reply.body.complete === true) break;
      expect(pages).toBeLessThan(20);
    }
    expect(seen).toEqual(stored);
    expect(incompleteWithoutTransitions).toBeGreaterThan(0);
    expect(cursor).toBe(`t${stored.transitions.at(-1)}.e${stored.events.at(-1)}`);
  });

  it("picks up a write made between two pages; nothing is lost or repeated", async () => {
    const { runId } = await startTask(h, a.user.token);
    const first = await page(runId, "?limit=2");
    expect(first.body.complete).toBe(false);
    const seen: string[] = first.body.transitions.map((row: { transition_id: string }) => row.transition_id);

    const plan = await claimStep(h, a.worker.token, "intake.plan");
    await done(h, a.worker.token, plan.attempt_id, { nodes: [{ id: "a", content: "do a" }] });

    let cursor: string = first.body.next_cursor;
    for (let pages = 0; pages < 50; pages += 1) {
      const reply = await page(runId, `?after=${cursor}&limit=2`);
      seen.push(...reply.body.transitions.map((row: { transition_id: string }) => row.transition_id));
      cursor = reply.body.next_cursor;
      if (reply.body.complete === true) break;
    }
    expect(seen).toEqual((await storedIds(runId)).transitions);
  });

  it("answers empty arrays and complete for a cursor at or beyond the watermark, echoing the cursor", async () => {
    const runId = await busyRun();
    const watermark = await maxIds(runId);
    const at = `t${watermark.transition_id}.e${watermark.event_id}`;
    for (const cursor of [at, "t9223372036854775807.e9223372036854775807", "t9999999999999999999.e9999999999999999999"]) {
      const reply = await page(runId, `?after=${cursor}`);
      expect(reply.status).toBe(200);
      expect(reply.body).toMatchObject({ transitions: [], events: [], complete: true, next_cursor: cursor, watermark });
    }
    const partial = await page(runId, `?after=t9999999999999999999.e0`);
    expect(partial.body).toMatchObject({ transitions: [], complete: true, next_cursor: `t9999999999999999999.e${watermark.event_id}` });
    expect(partial.body.events.map((row: { event_id: string }) => row.event_id)).toEqual((await storedIds(runId)).events);
  });

  it("answers 400 for a malformed cursor or limit", async () => {
    const { runId } = await startTask(h, a.user.token, "quick");
    const bad = [
      "?after=",
      "?after=t0",
      "?after=t01.e0",
      "?after=t-1.e0",
      "?after=x",
      "?after=t00000000000000000000.e0",
      "?limit=0",
      "?limit=2001",
      "?limit=1.5",
      "?limit=-1",
      "?limit=abc",
      "?limit=",
      "?limit=0100",
      "?limit=99999",
    ];
    for (const query of bad) {
      const reply = await page(runId, query);
      expect({ query, status: reply.status, code: reply.body.error?.code }).toEqual({ query, status: 400, code: "INVALID_REQUEST" });
    }
    // Decimal text whose value is not an integer, although it rounds to one as a double (review B8).
    for (const query of ["?limit=2000.000000000000001", "?limit=1999.999999999999999", "?limit=1.0000000000000000001"]) {
      const reply = await page(runId, query);
      expect({ query, status: reply.status, body: reply.body }).toEqual({
        query,
        status: 400,
        body: { error: { code: "INVALID_REQUEST", message: "limit must be an integer from 1 to 2000" } },
      });
    }
    // Integral decimal text denotes an integer and stays accepted.
    for (const query of ["?limit=1", "?limit=2000", "?limit=2000.0", "?limit=1.000", "?after=t0.e0&limit=1000", "?unknown=1"]) {
      expect({ query, status: (await page(runId, query)).status }).toEqual({ query, status: 200 });
    }
  });

  it("get_run_timeline answers what REST answers, and rejects malformed input", async () => {
    const runId = await busyRun();
    const rest = await page(runId, "?after=t2.e0&limit=4");
    const tool = await callTool(h, a.user.token, "get_run_timeline", { run_id: runId, after: "t2.e0", limit: 4 });
    expect(tool.isError).toBe(false);
    expect({ ...tool.body, as_of: null }).toEqual({ ...rest.body, as_of: null });

    for (const args of [
      { run_id: runId, after: "t01.e0" },
      { run_id: runId, limit: 0 },
      { run_id: runId, limit: 2001 },
    ]) {
      expect((await callTool(h, a.user.token, "get_run_timeline", args)).isError).toBe(true);
    }
    const bob = await actors(h, `timeline-bob-${users}`);
    expect((await callTool(h, bob.user.token, "get_run_timeline", { run_id: runId })).body.error.code).toBe("NOT_FOUND");
  });
});
