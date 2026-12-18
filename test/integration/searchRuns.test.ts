// API 3.4 searchRuns (GET /runs, protocol §14): the caller's runs across tasks with the board fields, filters and paging.
// Each describe owns its data; tests inside one describe only read it, so they pass alone and in any order.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { actors, claimStep, complete, createTask, done, startTask, type Actors } from "../helpers/flow.ts";
import { createHarness, type Harness } from "../helpers/harness.ts";
import { iso, microseconds, must, US_FORMAT } from "../helpers/monitoring.ts";

interface Scenario {
  waiting: { taskId: string; runId: string };
  finished: { taskId: string; runId: string };
  running: { taskId: string; runId: string; attemptId: string };
  ready: { taskId: string; runId: string };
}

const runIdsOf = (body: { runs: Array<{ run_id: string }> }): string[] => body.runs.map((run) => run.run_id);

describe("searchRuns board fields (AC1)", () => {
  let h: Harness;
  let a: Actors;
  let s: Scenario;
  let bobRunId: string;

  /** Latest transition matching the filter, at microsecond precision (the independent source). */
  async function transitionAt(runId: string, kind: string, entityId: string, toStatus?: string): Promise<string> {
    return microseconds(h.db.sql`select to_char(at at time zone 'UTC', ${US_FORMAT}) as t from transitions
      where run_id = ${runId} and entity_kind = ${kind} and entity_id = ${entityId} and (${toStatus ?? null}::text is null or to_status = ${toStatus ?? null})
      order by transition_id desc limit 1`);
  }

  beforeAll(async () => {
    h = await createHarness();
    a = await actors(h, "alice");
    // Built one after another so each claim takes the intended run.
    const finished = await startTask(h, a.user.token, "quick");
    await done(h, a.worker.token, (await claimStep(h, a.worker.token, "only.synthesis")).attempt_id, { stage_result: "PASS" });
    const waiting = await startTask(h, a.user.token, "quick");
    const asked = await claimStep(h, a.worker.token, "only.synthesis");
    must(await complete(h, a.worker.token, asked.attempt_id, { outcome: "NEEDS_HUMAN", result_md: "1. Which database?" }), 200, "ask");
    const running = await startTask(h, a.user.token, "quick");
    const attemptId = (await claimStep(h, a.worker.token, "only.synthesis")).attempt_id;
    const ready = await startTask(h, a.user.token, "simple");
    s = { finished, waiting, running: { ...running, attemptId }, ready };
    const bob = await actors(h, "bob");
    bobRunId = (await startTask(h, bob.user.token, "quick")).runId;
  });
  afterAll(async () => {
    await h.close();
  });

  it("returns only the caller's runs, newest first, each with the board fields", async () => {
    const reply = await h.call("GET", "/runs", { token: a.user.token });
    expect(reply.status).toBe(200);
    const body = reply.body;
    expect(runIdsOf(body)).toEqual([s.ready.runId, s.running.runId, s.waiting.runId, s.finished.runId]);
    expect(runIdsOf(body)).not.toContain(bobRunId);
    expect(body.next_cursor).toBeNull();
    expect(Date.parse(body.as_of)).not.toBeNaN();
    const [ready, running, waiting, finished] = body.runs;
    const holder = await h.db.sql`select last_seen_at from workers where worker_id = ${a.worker.workerId}`;
    const lastSeen = iso(holder[0]?.["last_seen_at"]);
    const runningRow = await h.db.sql`select hold_expires_at from runs where run_id = ${s.running.runId}`;
    const lease = await h.db.sql`select started_at, lease_expires_at from attempts where attempt_id = ${s.running.attemptId}`;

    expect(running).toMatchObject({
      task_id: s.running.taskId,
      status: "RUNNING",
      task_title: "# Build the thing",
      task_status: "IN_PROGRESS",
      priority: "medium",
      worker: { name: "alice-worker" },
      current_stage_id: "only",
      open_question_count: 0,
      ready_step_count: 0,
      ready_since: null,
      hold_expires_at: iso(runningRow[0]?.["hold_expires_at"]),
      worker_last_seen_at: lastSeen,
      running_attempt: {
        attempt_id: s.running.attemptId,
        step_id: "only.synthesis",
        started_at: iso(lease[0]?.["started_at"]),
        lease_expires_at: iso(lease[0]?.["lease_expires_at"]),
      },
      status_since: await transitionAt(s.running.runId, "run", s.running.runId),
    });
    expect(waiting).toMatchObject({
      status: "WAITING_FOR_HITL",
      task_status: "WAITING_FOR_HITL",
      worker: null,
      current_stage_id: "only",
      open_question_count: 1,
      ready_step_count: 0,
      hold_expires_at: null,
      worker_last_seen_at: null,
      running_attempt: null,
      status_since: await transitionAt(s.waiting.runId, "run", s.waiting.runId, "WAITING_FOR_HITL"),
    });
    expect(finished).toMatchObject({
      status: "DONE",
      task_status: "DONE",
      worker: { name: "alice-worker" },
      current_stage_id: null,
      hold_expires_at: null,
      worker_last_seen_at: lastSeen,
      running_attempt: null,
      status_since: await transitionAt(s.finished.runId, "run", s.finished.runId, "DONE"),
    });
    expect(finished.finished_at).not.toBeNull();
    expect(ready).toMatchObject({
      status: "RUNNING",
      task_status: "IN_PROGRESS",
      worker: null,
      current_stage_id: "intake",
      ready_step_count: 1,
      ready_since: iso(new Date(await transitionAt(s.ready.runId, "step", "intake.plan", "READY"))),
      hold_expires_at: null,
      worker_last_seen_at: null,
      running_attempt: null,
    });
    for (const run of body.runs) {
      expect(run).not.toHaveProperty("result_md");
      expect(Object.keys(run).join(",")).not.toContain("content");
    }
  });

  it("task_title is the first line of the content, cut to 200 characters", async () => {
    const titled = await actors(h, "titled");
    const lines: Array<[string, string]> = [
      [`${"é".repeat(150)}${"😀".repeat(60)}\nsecond`, `${"é".repeat(150)}${"😀".repeat(50)}`],
      ["first line\r\nsecond", "first line"],
      ["\nleading newline", ""],
    ];
    const ids: string[] = [];
    for (const [content] of lines) {
      const created = must(await h.call("POST", "/tasks", { token: titled.user.token, body: { content, workflow: "simple" } }), 201, "create");
      must(await h.call("POST", `/tasks/${created.body.task_id}/start`, { token: titled.user.token }), 201, "start");
      ids.push(created.body.task_id);
    }
    const reply = await h.call("GET", "/runs", { token: titled.user.token });
    expect(reply.body.runs.map((run: { task_id: string; task_title: string }) => [run.task_id, run.task_title])).toEqual(
      ids.map((taskId, index) => [taskId, lines[index]?.[1]]).toReversed(),
    );
  });
});

describe("searchRuns derived counts and ready time over a run's history (AC1)", () => {
  let h: Harness;

  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => {
    await h.close();
  });

  const item = async (token: string, runId: string): Promise<any> => {
    const reply = await h.call("GET", "/runs", { token });
    expect(reply.status).toBe(200);
    return reply.body.runs.find((run: { run_id: string }) => run.run_id === runId);
  };

  it("open_question_count counts only open questions", async () => {
    const a = await actors(h, "asker");
    const asking = await startTask(h, a.user.token, "quick");
    const first = await claimStep(h, a.worker.token, "only.synthesis");
    await complete(h, a.worker.token, first.attempt_id, { outcome: "NEEDS_HUMAN", result_md: "1. Which database?" });
    const answers = { answers: [{ question: 1, text: "PostgreSQL" }] };
    must(await h.call("POST", `/tasks/${asking.taskId}/answers`, { token: a.user.token, body: answers, headers: { "idempotency-key": "a1" } }), 200, "answer");
    const second = await claimStep(h, a.worker.token, "only.synthesis");
    await complete(h, a.worker.token, second.attempt_id, { outcome: "NEEDS_HUMAN", result_md: "2. Which port?" });
    expect(await item(a.user.token, asking.runId)).toMatchObject({ status: "WAITING_FOR_HITL", open_question_count: 1 });
  });

  it("ready_since after a retry is when the step became READY again", async () => {
    const a = await actors(h, "retrier");
    const retried = await startTask(h, a.user.token, "simple");
    const plan = await claimStep(h, a.worker.token, "intake.plan");
    const failed = await complete(h, a.worker.token, plan.attempt_id, { outcome: "FAILED", failure: { cause: "PROVIDER", detail: "rate limited" } });
    expect(failed.body).toMatchObject({ step_status: "READY", run_status: "RUNNING" });
    const ready = await h.db.sql`select at from transitions
      where run_id = ${retried.runId} and entity_kind = 'step' and entity_id = 'intake.plan' and to_status = 'READY' order by transition_id`;
    expect(ready.length).toBe(2);
    expect(await item(a.user.token, retried.runId)).toMatchObject({ ready_step_count: 1, ready_since: iso(ready[1]?.["at"]), running_attempt: null });
  });

  it("ready_since is the earliest, across READY steps, of each step's latest READY transition by id, whatever the clock order", async () => {
    const a = await actors(h, "clock");
    const { runId } = await startTask(h, a.user.token, "simple");
    // Fixture: two READY steps whose transition times run against their ids.
    await h.db.sql`update steps set status = 'READY' where run_id = ${runId} and step_id = 'intake.check'`;
    await h.db.sql`insert into transitions (run_id, entity_kind, entity_id, from_status, to_status, at)
      values (${runId}, 'step', 'intake.plan', 'READY', 'READY', '2026-01-01T09:00:00Z'),
             (${runId}, 'step', 'intake.check', 'READY', 'READY', '2026-01-01T09:45:00Z')`;
    const ids = await h.db.sql`select transition_id, entity_id from transitions
      where run_id = ${runId} and entity_kind = 'step' and to_status = 'READY' order by transition_id`;
    expect(ids.map((row) => row["entity_id"])).toEqual(["intake.plan", "intake.check", "intake.plan", "intake.check"]);
    const [planFirst, checkFirst] = ids.map((row) => String(row["transition_id"]));
    await h.db.sql`update transitions set at = '2026-01-01T10:00:00Z' where transition_id = ${planFirst ?? ""}`;
    await h.db.sql`update transitions set at = '2026-01-01T08:30:00Z' where transition_id = ${checkFirst ?? ""}`;
    // By id: plan's latest READY is 09:00, check's is 09:45; the earliest of those is 09:00.
    // max(at) per step would give 10:00 and 09:45; min(at) per step would give 09:00 and 08:30.
    expect(await item(a.user.token, runId)).toMatchObject({ ready_step_count: 2, ready_since: "2026-01-01T09:00:00.000Z" });
  });
});

describe("searchRuns filters and paging (AC2, AC3)", () => {
  let h: Harness;
  let a: Actors;
  const runs: Record<string, { taskId: string; runId: string; startedAt: string }> = {};

  const runIds = async (query: string): Promise<string[]> => {
    const reply = await h.call("GET", `/runs?${query}`, { token: a.user.token });
    expect({ query, status: reply.status }).toEqual({ query, status: 200 });
    return runIdsOf(reply.body);
  };

  async function start(name: string, workflow: string, taskId?: string): Promise<void> {
    const id = taskId ?? (await createTask(h, a.user.token, workflow));
    const runId = must(await h.call("POST", `/tasks/${id}/start`, { token: a.user.token }), 201, "start").body.run_id;
    const startedAt = await microseconds(h.db.sql`select to_char(started_at at time zone 'UTC', ${US_FORMAT}) as t from runs where run_id = ${runId}`);
    runs[name] = { taskId: id, runId, startedAt };
  }

  beforeAll(async () => {
    h = await createHarness();
    a = await actors(h, "filters");
    await start("quickOld", "quick");
    must(await h.call("POST", `/tasks/${runs["quickOld"]?.taskId}/cancel`, { token: a.user.token }), 200, "cancel");
    await start("simple1", "simple");
    await start("quickNew", "quick", runs["quickOld"]?.taskId);
    await start("simple2", "simple");
  });
  afterAll(async () => {
    await h.close();
  });

  const id = (name: string): string => runs[name]?.runId ?? "";
  const at = (name: string): string => encodeURIComponent(runs[name]?.startedAt ?? "");

  it("status takes one or several run statuses; an older run carries its task's status from the newest run", async () => {
    expect(await runIds("status=CANCELLED")).toEqual([id("quickOld")]);
    expect(await runIds("status=RUNNING")).toEqual([id("simple2"), id("quickNew"), id("simple1")]);
    expect(await runIds("status=CANCELLED,RUNNING")).toEqual([id("simple2"), id("quickNew"), id("simple1"), id("quickOld")]);
    expect(await runIds("status=DONE,FAILED")).toEqual([]);
    expect(await runIds("status=RUNNING,RUNNING&workflow=quick")).toEqual([id("quickNew")]);
    const old = await h.call("GET", "/runs?status=CANCELLED", { token: a.user.token });
    expect(old.body.runs[0]).toMatchObject({ run_id: id("quickOld"), status: "CANCELLED", task_status: "IN_PROGRESS" });
  });

  it("workflow, workflow_version and the strict start-time bounds select runs", async () => {
    expect(await runIds("workflow=simple")).toEqual([id("simple2"), id("simple1")]);
    expect(await runIds("workflow=quick&workflow_version=v1.0.0")).toEqual([id("quickNew"), id("quickOld")]);
    expect(await runIds("workflow_version=v9.9.9")).toEqual([]);
    expect(await runIds(`started_after=${at("simple1")}`)).toEqual([id("simple2"), id("quickNew")]);
    expect(await runIds(`started_before=${at("quickNew")}`)).toEqual([id("simple1"), id("quickOld")]);
    expect(await runIds(`started_after=${at("quickOld")}&started_before=${at("simple2")}`)).toEqual([id("quickNew"), id("simple1")]);
  });

  it("latest_only keeps each task's newest run, chosen before the other filters", async () => {
    expect(await runIds("latest_only=true")).toEqual([id("simple2"), id("quickNew"), id("simple1")]);
    expect(await runIds("latest_only=false")).toHaveLength(4);
    expect(await runIds("latest_only=true&status=CANCELLED")).toEqual([]);
  });

  it("following next_cursor visits every run exactly once", async () => {
    const all = await runIds("");
    for (const limit of [1, 2, 3]) {
      const seen: string[] = [];
      let cursor: string | null = null;
      let pages = 0;
      do {
        const query: string = `limit=${limit}${cursor === null ? "" : `&cursor=${encodeURIComponent(cursor)}`}`;
        const reply = await h.call("GET", `/runs?${query}`, { token: a.user.token });
        expect(reply.status).toBe(200);
        expect(reply.body.runs.length).toBeLessThanOrEqual(limit);
        seen.push(...runIdsOf(reply.body));
        cursor = reply.body.next_cursor;
        pages += 1;
      } while (cursor !== null && pages < 10);
      expect({ limit, seen }).toEqual({ limit, seen: all });
    }
    const filtered = await h.call("GET", "/runs?workflow=simple&limit=1", { token: a.user.token });
    const next = await h.call("GET", `/runs?workflow=simple&limit=1&cursor=${encodeURIComponent(filtered.body.next_cursor)}`, { token: a.user.token });
    expect([...runIdsOf(filtered.body), ...runIdsOf(next.body)]).toEqual([id("simple2"), id("simple1")]);
    expect(next.body.next_cursor).toBeNull();
  });

  it("answers 401 without a user token", async () => {
    expect((await h.call("GET", "/runs")).status).toBe(401);
  });
});

describe("searchRuns paging over identical start times (AC3)", () => {
  let h: Harness;

  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => {
    await h.close();
  });

  /** Starts `count` runs of a fresh user, all at `startedAt` (a fixture), and follows limit=1 pages to the end. */
  async function traverseTied(name: string, startedAt: string, count: number): Promise<{ expected: string[]; seen: string[]; pages: number }> {
    const a = await actors(h, name);
    const ids: string[] = [];
    for (let index = 0; index < count; index += 1) ids.push((await startTask(h, a.user.token, "simple")).runId);
    await h.db.sql`update runs set started_at = ${startedAt}::timestamptz where run_id = any(${ids}::uuid[])`;
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const query: string = `limit=1${cursor === null ? "" : `&cursor=${encodeURIComponent(cursor)}`}`;
      const reply = await h.call("GET", `/runs?${query}`, { token: a.user.token });
      expect({ query, status: reply.status }).toEqual({ query, status: 200 });
      seen.push(...runIdsOf(reply.body));
      cursor = reply.body.next_cursor;
      pages += 1;
    } while (cursor !== null && pages < 10);
    return { expected: ids.toSorted().toReversed(), seen, pages };
  }

  const ties: Array<[string, string]> = [
    ["now", "2026-02-01T00:00:00.000500Z"],
    ["before the epoch by a microsecond", "1969-12-31T23:59:59.999999Z"],
    ["long before the epoch", "1601-01-01T00:00:00.000001Z"],
    ["far in the future at microsecond precision", "2256-01-01T00:00:00.000001Z"],
    ["at the last supported microsecond", "9999-12-31T23:59:59.999999Z"],
  ];
  for (const [label, startedAt] of ties) {
    it(`visits runs that all start at the same microsecond (${label}) once each with limit=1, ending at null`, async () => {
      const { expected, seen, pages } = await traverseTied(`ties-${userNameOf(label)}`, startedAt, 3);
      expect(seen).toEqual(expected);
      expect(pages).toBe(3);
    });
  }
});

/** A short user name from a test label. */
function userNameOf(label: string): string {
  return label.replaceAll(/[^a-z]/g, "").slice(0, 20);
}
