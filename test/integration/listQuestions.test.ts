// API 3.4 listQuestions (GET /tasks/{task_id}/questions, protocol §14): a task's question history by number, optionally
// for one run at that run's revision. Read-only cases share one fixture; every case that writes builds its own data.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { actors, claimStep, complete, startTask, type Actors } from "../helpers/flow.ts";
import { createHarness, type CallResult, type Harness } from "../helpers/harness.ts";
import { attemptStatus, cursorOf, iso, must } from "../helpers/monitoring.ts";

const MISSING = "00000000-0000-4000-8000-000000000000";

const numbersOf = (reply: CallResult): number[] => reply.body.questions.map((question: { number: number }) => question.number);

/** A question opened by `worker` on the next claim, which must be the only synthesis step of a quick run. */
async function ask(h: Harness, worker: Actors["worker"], text: string): Promise<string> {
  const work = await claimStep(h, worker.token, "only.synthesis");
  must(await complete(h, worker.token, work.attempt_id, { outcome: "NEEDS_HUMAN", result_md: text }), 200, "ask");
  return work.attempt_id;
}

async function answer(h: Harness, token: string, taskId: string, question: number, text: string): Promise<void> {
  const body = { answers: [{ question, text }] };
  must(await h.call("POST", `/tasks/${taskId}/answers`, { token, body, headers: { "idempotency-key": `${taskId}-${question}` } }), 200, "answer");
}

describe("listQuestions history (AC5, AC6)", () => {
  let h: Harness;
  let a: Actors;
  let taskId: string;
  let firstRun: string;
  let secondRun: string;
  let otherTask: string;
  let otherRun: string;
  const asked: string[] = [];

  beforeAll(async () => {
    h = await createHarness();
    a = await actors(h, "alice");
    ({ taskId, runId: firstRun } = await startTask(h, a.user.token, "quick"));
    asked.push(await ask(h, a.worker, "1. Which database?"));
    await answer(h, a.user.token, taskId, 1, "PostgreSQL");
    asked.push(await ask(h, a.worker, "2. Which port?"));
    must(await h.call("POST", `/tasks/${taskId}/cancel`, { token: a.user.token }), 200, "cancel");
    secondRun = must(await h.call("POST", `/tasks/${taskId}/start`, { token: a.user.token }), 201, "restart").body.run_id;
    asked.push(await ask(h, a.worker, "3. Café?"));
    ({ taskId: otherTask, runId: otherRun } = await startTask(h, a.user.token, "quick"));
  });
  afterAll(async () => {
    await h.close();
  });

  const list = async (query = "", task = taskId, token = a.user.token): Promise<CallResult> =>
    h.call("GET", `/tasks/${task}/questions${query === "" ? "" : `?${query}`}`, { token });

  /** The questions as the contract renders them, from the table (the independent source). */
  async function stored(): Promise<unknown[]> {
    const rows = await h.db.sql`select * from questions where task_id = ${taskId} order by number`;
    return rows.map((row) => ({
      number: row["number"],
      run_id: row["run_id"],
      step_id: row["step_id"],
      attempt_id: row["attempt_id"],
      body: row["body"],
      opened_at: iso(row["opened_at"]),
      answer: row["answer"],
      answered_at: iso(row["answered_at"]),
      closed_at: iso(row["closed_at"]),
    }));
  }

  it("returns every question of the task, open and closed, by number, without a watermark", async () => {
    const reply = await list();
    expect(reply.status).toBe(200);
    expect(reply.body).toEqual({ questions: await stored(), next_cursor: null, watermark: null });
    const [answered, cancelled, open] = reply.body.questions;
    expect(answered).toMatchObject({ number: 1, run_id: firstRun, attempt_id: asked[0], answer: "PostgreSQL", body: "1. Which database?" });
    expect(answered.answered_at).not.toBeNull();
    expect(cancelled).toMatchObject({ number: 2, run_id: firstRun, attempt_id: asked[1], answer: null, answered_at: null });
    expect(cancelled.closed_at).not.toBeNull();
    expect(open).toMatchObject({ number: 3, run_id: secondRun, attempt_id: asked[2], body: "3. Café?", answer: null, closed_at: null });
  });

  it("with run_id returns that run's questions and the watermark getRun reports at the same revision", async () => {
    for (const [task, runId, numbers] of [
      [taskId, firstRun, [1, 2]],
      [taskId, secondRun, [3]],
      [otherTask, otherRun, []],
    ] as const) {
      const reply = await list(`run_id=${runId}`, task);
      expect(reply.status).toBe(200);
      expect(numbersOf(reply)).toEqual(numbers);
      const run = await h.call("GET", `/runs/${runId}`, { token: a.user.token });
      expect(reply.body.watermark).toEqual(run.body.watermark);
    }
    expect(numbersOf(await list(`run_id=${secondRun.toUpperCase()}`))).toEqual([3]);
  });

  it("pages by number with an opaque cursor", async () => {
    const seen: number[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const query: string = `limit=1${cursor === null ? "" : `&cursor=${encodeURIComponent(cursor)}`}`;
      const reply = await list(query);
      expect(reply.status).toBe(200);
      seen.push(...numbersOf(reply));
      cursor = reply.body.next_cursor;
      pages += 1;
    } while (cursor !== null && pages < 10);
    expect(seen).toEqual([1, 2, 3]);
    const page = await list(`run_id=${firstRun}&limit=1`);
    const next = await list(`run_id=${firstRun}&limit=1&cursor=${encodeURIComponent(page.body.next_cursor)}`);
    expect(numbersOf(next)).toEqual([2]);
    expect(next.body.next_cursor).toBeNull();
    expect(next.body.watermark).toEqual(page.body.watermark);
  });

  it("accepts a cursor up to the largest question number", async () => {
    const reply = await list(`cursor=${cursorOf("2147483647")}`);
    expect(reply.status).toBe(200);
    expect(reply.body).toEqual({ questions: [], next_cursor: null, watermark: null });
    expect(numbersOf(await list(`cursor=${cursorOf("2")}`))).toEqual([3]);
  });

  it("answers 404 for a foreign or missing task, or a run_id that is not a run of the task", async () => {
    const bob = await actors(h, "bob");
    const bobTask = await startTask(h, bob.user.token, "quick");
    const cases: Array<[string, string, string]> = [
      [bob.user.token, taskId, ""],
      [a.user.token, MISSING, ""],
      [a.user.token, taskId, `run_id=${otherRun}`],
      [a.user.token, taskId, `run_id=${bobTask.runId}`],
      [a.user.token, taskId, `run_id=${MISSING}`],
      [a.user.token, bobTask.taskId, ""],
    ];
    for (const [token, task, query] of cases) {
      const reply = await list(query, task, token);
      expect({ task, query, status: reply.status, code: reply.body.error?.code }).toEqual({ task, query, status: 404, code: "NOT_FOUND" });
    }
  });

  it("answers 400 to a malformed run_id, limit or cursor", async () => {
    const one = cursorOf("1");
    const bad = [
      "run_id=nope",
      "run_id=",
      "limit=0",
      "limit=101",
      "limit=x",
      "cursor=",
      "cursor=garbage",
      `cursor=${"a".repeat(201)}`,
      `cursor=${cursorOf("0")}`,
      `cursor=${cursorOf("01")}`,
      `cursor=${cursorOf("+1")}`,
      `cursor=${cursorOf(" 1")}`,
      `cursor=${cursorOf("1 ")}`,
      `cursor=${cursorOf("1e3")}`,
      `cursor=${cursorOf("2147483648")}`,
      `cursor=${cursorOf("99999999999")}`,
      `cursor=${encodeURIComponent(`${one}==`)}`,
      `cursor=${encodeURIComponent(`${one.slice(0, 1)} ${one.slice(1)}`)}`,
      `cursor=${encodeURIComponent(`${one.slice(0, 1)}R`)}`,
      `cursor=${encodeURIComponent(Buffer.from("12", "utf8").toString("base64"))}`,
    ];
    expect(one).toBe("MQ");
    for (const query of bad) {
      const reply = await list(query);
      expect({ query, status: reply.status, code: reply.body.error?.code }).toEqual({ query, status: 400, code: "INVALID_REQUEST" });
    }
  });
});

describe("listQuestions revisions (AC5)", () => {
  let h: Harness;

  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => {
    await h.close();
  });

  it("the watermark moves when the run changes", async () => {
    const a = await actors(h, "mover");
    const { taskId, runId } = await startTask(h, a.user.token, "quick");
    await ask(h, a.worker, "1. Which port?");
    const before = must(await h.call("GET", `/tasks/${taskId}/questions?run_id=${runId}`, { token: a.user.token }), 200, "before").body;
    await answer(h, a.user.token, taskId, 1, "5432");
    const after = must(await h.call("GET", `/tasks/${taskId}/questions?run_id=${runId}`, { token: a.user.token }), 200, "after").body;
    expect(BigInt(after.watermark.transition_id)).toBeGreaterThan(BigInt(before.watermark.transition_id));
    expect(after.questions[0]).toMatchObject({ number: 1, answer: "5432" });
  });

  /** Waits until a backend of the test database waits on a lock while reading `table`; bounded, so it never hangs. */
  async function waitForLockWaiter(table: string, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const rows = await h.db.sql`select count(*)::int as waiting from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock' and query like ${`%from ${table}%`}`;
      if (rows[0]?.["waiting"] === 1) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`no request waited on ${table} within ${timeoutMs} ms`);
  }

  it("reads the page and the watermark in one snapshot, even when a writer commits between the two reads", async () => {
    const a = await actors(h, "snapshot");
    const { taskId, runId } = await startTask(h, a.user.token, "quick");
    await ask(h, a.worker, "1. Which region?");
    const path = `/tasks/${taskId}/questions?run_id=${runId}`;
    const before = must(await h.call("GET", path, { token: a.user.token }), 200, "before").body;

    // Barrier: the writer holds the events table, so the read's watermark statement waits after its page query;
    // the writer then changes the page and the watermark and commits before that statement continues.
    let during: Promise<CallResult> | undefined;
    await h.db.sql.begin(async (tx) => {
      await tx`lock table events in access exclusive mode`;
      during = h.call("GET", path, { token: a.user.token });
      await waitForLockWaiter("events", 5000);
      await tx`update questions set answer = 'eu-west', answered_at = clock_timestamp(), closed_at = clock_timestamp()
        where task_id = ${taskId} and number = 1`;
      await tx`insert into transitions (run_id, entity_kind, entity_id, from_status, to_status)
        values (${runId}, 'run', ${runId}, 'WAITING_FOR_HITL', 'RUNNING')`;
    });
    const old = must(await (during ?? Promise.reject(new Error("the read never started"))), 200, "during").body;
    expect(old.questions[0]).toMatchObject({ number: 1, answer: null });
    expect(old.watermark).toEqual(before.watermark);

    const fresh = must(await h.call("GET", path, { token: a.user.token }), 200, "after").body;
    expect(fresh.questions[0]).toMatchObject({ number: 1, answer: "eu-west" });
    expect(BigInt(fresh.watermark.transition_id)).toBeGreaterThan(BigInt(before.watermark.transition_id));
  });
});

describe("listQuestions expiry (AC6)", () => {
  let h: Harness;

  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => {
    await h.close();
  });

  it("a run_id of another task answers 404 and expires nothing, not even the caller's own lapsed lease", async () => {
    const a = await actors(h, "owner");
    const lapsed = await startTask(h, a.user.token, "quick");
    const attemptId = (await claimStep(h, a.worker.token, "only.synthesis")).attempt_id;
    const other = await startTask(h, a.user.token, "quick");
    await h.expireLease(attemptId);

    const mismatched = await h.call("GET", `/tasks/${lapsed.taskId}/questions?run_id=${other.runId}`, { token: a.user.token });
    expect({ status: mismatched.status, code: mismatched.body.error?.code }).toEqual({ status: 404, code: "NOT_FOUND" });
    expect(await attemptStatus(h, attemptId)).toBe("RUNNING");

    must(await h.call("GET", `/tasks/${lapsed.taskId}/questions`, { token: a.user.token }), 200, "owned");
    expect(await attemptStatus(h, attemptId)).toBe("LEASE_LOST");
  });

  it("a foreign task answers 404 and leaves its owner's lapsed lease alone", async () => {
    const owner = await actors(h, "foreign-owner");
    const caller = await actors(h, "caller");
    const { taskId } = await startTask(h, owner.user.token, "quick");
    const attemptId = (await claimStep(h, owner.worker.token, "only.synthesis")).attempt_id;
    await h.expireLease(attemptId);
    expect((await h.call("GET", `/tasks/${taskId}/questions`, { token: caller.user.token })).status).toBe(404);
    expect(await attemptStatus(h, attemptId)).toBe("RUNNING");
  });
});
