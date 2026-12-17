// API 3.4 searchRuns (GET /runs, protocol §14): the caller's runs across tasks with the board fields, filters and paging.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { actors, claimStep, complete, createTask, done, startTask, type Actors } from "../helpers/flow.ts";
import { createHarness, type CallResult, type Harness } from "../helpers/harness.ts";

/** Throws unless the call answered `status` (setup code runs outside test blocks, where `expect` does not belong). */
function must(reply: CallResult, status: number, what: string): CallResult {
  if (reply.status !== status) throw new Error(`${what}: expected ${status}, got ${reply.status} ${reply.text}`);
  return reply;
}

/** An opaque cursor made of the given text. */
function cursorOf(text: string): string {
  return encodeURIComponent(Buffer.from(text, "utf8").toString("base64url"));
}

/** A timestamp read from the database, as the API renders it. */
function iso(value: unknown): string {
  if (!(value instanceof Date)) throw new Error(`expected a timestamp, got ${JSON.stringify(value)}`);
  return value.toISOString();
}

interface Scenario {
  waiting: { taskId: string; runId: string };
  finished: { taskId: string; runId: string };
  running: { taskId: string; runId: string; attemptId: string };
  ready: { taskId: string; runId: string };
}

describe("searchRuns", () => {
  let h: Harness;
  let a: Actors;
  let s: Scenario;
  let bobRunId: string;

  const search = async (query = "", token = a.user.token): Promise<any> => {
    const reply = await h.call("GET", `/runs${query === "" ? "" : `?${query}`}`, { token });
    expect({ query, status: reply.status }).toEqual({ query, status: 200 });
    return reply.body;
  };

  /** Database time of the latest transition matching the filter, as an ISO string (the independent source). */
  async function transitionAt(runId: string, kind: string, entityId: string, toStatus?: string): Promise<string> {
    const rows = await h.db.sql`select at from transitions
      where run_id = ${runId} and entity_kind = ${kind} and entity_id = ${entityId} and (${toStatus ?? null}::text is null or to_status = ${toStatus ?? null})
      order by transition_id desc limit 1`;
    return iso(rows[0]?.["at"]);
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

  it("returns only the caller's runs, newest first, each with the board fields (AC1)", async () => {
    const body = await search();
    expect(body.runs.map((run: { run_id: string }) => run.run_id)).toEqual([s.ready.runId, s.running.runId, s.waiting.runId, s.finished.runId]);
    expect(body.runs.map((run: { run_id: string }) => run.run_id)).not.toContain(bobRunId);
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
      ready_since: await transitionAt(s.ready.runId, "step", "intake.plan", "READY"),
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
    const lines: Array<[string, string]> = [
      [`${"é".repeat(150)}${"😀".repeat(60)}\nsecond`, `${"é".repeat(150)}${"😀".repeat(50)}`],
      ["first line\r\nsecond", "first line"],
      ["\nleading newline", ""],
    ];
    const titles = await createTitled(lines.map(([content]) => content));
    const body = await search(`limit=${lines.length}`);
    expect(body.runs.map((run: { task_id: string; task_title: string }) => [run.task_id, run.task_title])).toEqual(
      titles.map((taskId, index) => [taskId, lines[index]?.[1]]).toReversed(),
    );
  });

  async function createTitled(contents: string[]): Promise<string[]> {
    const ids: string[] = [];
    for (const content of contents) {
      const created = await h.call("POST", "/tasks", { token: a.user.token, body: { content, workflow: "simple" } });
      expect(created.status).toBe(201);
      expect((await h.call("POST", `/tasks/${created.body.task_id}/start`, { token: a.user.token })).status).toBe(201);
      ids.push(created.body.task_id);
    }
    return ids;
  }
});

describe("searchRuns filters, paging and errors", () => {
  let h: Harness;
  let a: Actors;
  const runs: Record<string, { taskId: string; runId: string; startedAt: string }> = {};

  const runIds = async (query: string): Promise<string[]> => {
    const reply = await h.call("GET", `/runs?${query}`, { token: a.user.token });
    expect({ query, status: reply.status }).toEqual({ query, status: 200 });
    return reply.body.runs.map((run: { run_id: string }) => run.run_id);
  };

  async function start(name: string, workflow: string, taskId?: string): Promise<void> {
    const id = taskId ?? (await createTask(h, a.user.token, workflow));
    const started = await h.call("POST", `/tasks/${id}/start`, { token: a.user.token });
    expect(started.status).toBe(201);
    runs[name] = { taskId: id, runId: started.body.run_id, startedAt: await microseconds("runs", "started_at", "run_id", started.body.run_id) };
  }

  /** A timestamp column at full database precision (the reply's ISO strings stop at milliseconds). */
  async function microseconds(table: string, column: string, key: string, value: string): Promise<string> {
    const rows = await h.db.sql`select to_char(${h.db.sql(column)} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as at
      from ${h.db.sql(table)} where ${h.db.sql(key)} = ${value}`;
    return String(rows[0]?.["at"]);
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

  it("status takes one or several run statuses (AC2)", async () => {
    expect(await runIds("status=CANCELLED")).toEqual([id("quickOld")]);
    expect(await runIds("status=RUNNING")).toEqual([id("simple2"), id("quickNew"), id("simple1")]);
    expect(await runIds("status=CANCELLED,RUNNING")).toEqual([id("simple2"), id("quickNew"), id("simple1"), id("quickOld")]);
    expect(await runIds("status=DONE,FAILED")).toEqual([]);
    expect(await runIds("status=RUNNING,RUNNING&workflow=quick")).toEqual([id("quickNew")]);
  });

  it("workflow, workflow_version and the strict start-time bounds select runs (AC2)", async () => {
    expect(await runIds("workflow=simple")).toEqual([id("simple2"), id("simple1")]);
    expect(await runIds("workflow=quick&workflow_version=v1.0.0")).toEqual([id("quickNew"), id("quickOld")]);
    expect(await runIds("workflow_version=v9.9.9")).toEqual([]);
    expect(await runIds(`started_after=${at("simple1")}`)).toEqual([id("simple2"), id("quickNew")]);
    expect(await runIds(`started_before=${at("quickNew")}`)).toEqual([id("simple1"), id("quickOld")]);
    expect(await runIds(`started_after=${at("quickOld")}&started_before=${at("simple2")}`)).toEqual([id("quickNew"), id("simple1")]);
  });

  it("latest_only keeps each task's newest run, chosen before the other filters (AC2)", async () => {
    expect(await runIds("latest_only=true")).toEqual([id("simple2"), id("quickNew"), id("simple1")]);
    expect(await runIds("latest_only=false")).toHaveLength(4);
    expect(await runIds("latest_only=true&status=CANCELLED")).toEqual([]);
    expect(await runIds("status=CANCELLED")).toEqual([id("quickOld")]);
  });

  it("status_changed_after keeps runs whose status changed strictly later (AC2)", async () => {
    const before = await h.call("GET", "/runs", { token: a.user.token });
    expect(await runIds(`status_changed_after=${encodeURIComponent(before.body.as_of)}`)).toEqual([]);
    expect((await h.call("POST", `/tasks/${runs["simple1"]?.taskId}/cancel`, { token: a.user.token })).status).toBe(200);
    const changed = await h.call("GET", `/runs?status_changed_after=${encodeURIComponent(before.body.as_of)}`, { token: a.user.token });
    expect(changed.body.runs.map((run: { run_id: string }) => run.run_id)).toEqual([id("simple1")]);
    const rows = await h.db.sql`select to_char(at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as at,
        to_char((at - interval '1 microsecond') at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as before
      from transitions where run_id = ${id("simple1")} and entity_kind = 'run' order by transition_id desc limit 1`;
    const since = String(rows[0]?.["at"]);
    const justBefore = String(rows[0]?.["before"]);
    expect(changed.body.runs[0].status_since).toBe(new Date(since).toISOString());
    expect(await runIds(`status_changed_after=${encodeURIComponent(since)}`)).toEqual([]);
    expect(await runIds(`status_changed_after=${encodeURIComponent(justBefore)}`)).toEqual([id("simple1")]);
  });

  it("following next_cursor visits every run exactly once (AC3)", async () => {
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
        seen.push(...reply.body.runs.map((run: { run_id: string }) => run.run_id));
        cursor = reply.body.next_cursor;
        pages += 1;
      } while (cursor !== null && pages < 10);
      expect({ limit, seen }).toEqual({ limit, seen: all });
    }
    const filtered = await h.call("GET", "/runs?workflow=simple&limit=1", { token: a.user.token });
    const next = await h.call("GET", `/runs?workflow=simple&limit=1&cursor=${encodeURIComponent(filtered.body.next_cursor)}`, { token: a.user.token });
    expect([...filtered.body.runs, ...next.body.runs].map((run: { run_id: string }) => run.run_id)).toEqual([id("simple2"), id("simple1")]);
    expect(next.body.next_cursor).toBeNull();
  });

  it("answers 400 to malformed filters, limits and cursors (AC2)", async () => {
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
      "started_after=yesterday",
      "started_before=2026-13-01T00:00:00Z",
      "status_changed_after=",
      "limit=0",
      "limit=101",
      "limit=abc",
      "limit=0100",
      "cursor=garbage",
      `cursor=${cursorOf("1:not-a-uuid-at-all-but-36-chars-long")}`,
      `cursor=${cursorOf(`1:${"-".repeat(36)}`)}`,
      `cursor=${cursorOf(`${"9".repeat(25)}:00000000-0000-4000-8000-000000000000`)}`,
      `cursor=${"a".repeat(201)}`,
      "cursor=%00",
    ];
    for (const query of bad) {
      const reply = await h.call("GET", `/runs?${query}`, { token: a.user.token });
      expect({ query, status: reply.status, code: reply.body.error?.code }).toEqual({ query, status: 400, code: "INVALID_REQUEST" });
    }
  });

  it("answers 401 without a user token", async () => {
    expect((await h.call("GET", "/runs")).status).toBe(401);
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

  async function attemptStatus(attemptId: string): Promise<string> {
    const rows = await h.db.sql`select status from attempts where attempt_id = ${attemptId}`;
    return String(rows[0]?.["status"]);
  }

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
    expect(await attemptStatus(myAttempt)).toBe("LEASE_LOST");
    expect(await attemptStatus(bobAttempt)).toBe("RUNNING");
    const item = reply.body.runs.find((run: { run_id: string }) => run.run_id === mine.runId);
    expect(item.running_attempt).toBeNull();
    expect(item.ready_step_count).toBe(1);
  });
});

describe("searchRuns counts and ready time over a run's history (AC1)", () => {
  let h: Harness;
  let a: Actors;

  beforeAll(async () => {
    h = await createHarness();
    a = await actors(h, "history");
  });
  afterAll(async () => {
    await h.close();
  });

  const item = async (runId: string): Promise<any> => {
    const reply = await h.call("GET", "/runs", { token: a.user.token });
    expect(reply.status).toBe(200);
    return reply.body.runs.find((run: { run_id: string }) => run.run_id === runId);
  };

  it("open_question_count counts only open questions; ready_since is when the step last became READY", async () => {
    const asking = await startTask(h, a.user.token, "quick");
    const first = await claimStep(h, a.worker.token, "only.synthesis");
    await complete(h, a.worker.token, first.attempt_id, { outcome: "NEEDS_HUMAN", result_md: "1. Which database?" });
    const answers = { answers: [{ question: 1, text: "PostgreSQL" }] };
    expect((await h.call("POST", `/tasks/${asking.taskId}/answers`, { token: a.user.token, body: answers, headers: { "idempotency-key": "a1" } })).status).toBe(
      200,
    );
    const second = await claimStep(h, a.worker.token, "only.synthesis");
    await complete(h, a.worker.token, second.attempt_id, { outcome: "NEEDS_HUMAN", result_md: "2. Which port?" });
    expect(await item(asking.runId)).toMatchObject({ status: "WAITING_FOR_HITL", open_question_count: 1 });

    const retried = await startTask(h, a.user.token, "simple");
    const plan = await claimStep(h, a.worker.token, "intake.plan");
    const failed = await complete(h, a.worker.token, plan.attempt_id, { outcome: "FAILED", failure: { cause: "PROVIDER", detail: "rate limited" } });
    expect(failed.body).toMatchObject({ step_status: "READY", run_status: "RUNNING" });
    const ready = await h.db.sql`select at from transitions
      where run_id = ${retried.runId} and entity_kind = 'step' and entity_id = 'intake.plan' and to_status = 'READY' order by transition_id`;
    expect(ready.length).toBe(2);
    expect(await item(retried.runId)).toMatchObject({ ready_step_count: 1, ready_since: iso(ready[1]?.["at"]), running_attempt: null });
  });
});
