// API 3.4 listQuestions (GET /tasks/{task_id}/questions, protocol §14): a task's question history by number, optionally
// for one run at that run's revision.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { actors, claimStep, complete, startTask, type Actors } from "../helpers/flow.ts";
import { createHarness, type CallResult, type Harness } from "../helpers/harness.ts";

const MISSING = "00000000-0000-4000-8000-000000000000";

function must(reply: CallResult, status: number, what: string): CallResult {
  if (reply.status !== status) throw new Error(`${what}: expected ${status}, got ${reply.status} ${reply.text}`);
  return reply;
}

function iso(value: unknown): string | null {
  if (value === null) return null;
  if (!(value instanceof Date)) throw new Error(`expected a timestamp, got ${JSON.stringify(value)}`);
  return value.toISOString();
}

function cursorOf(text: string): string {
  return encodeURIComponent(Buffer.from(text, "utf8").toString("base64url"));
}

describe("listQuestions", () => {
  let h: Harness;
  let a: Actors;
  let bob: Actors;
  let taskId: string;
  let firstRun: string;
  let secondRun: string;
  let otherRun: string;
  let bobRun: string;
  let bobAttempt: string;
  const asked: string[] = [];

  async function ask(text: string): Promise<void> {
    const work = await claimStep(h, a.worker.token, "only.synthesis");
    must(await complete(h, a.worker.token, work.attempt_id, { outcome: "NEEDS_HUMAN", result_md: text }), 200, "ask");
    asked.push(work.attempt_id);
  }

  beforeAll(async () => {
    h = await createHarness();
    a = await actors(h, "alice");
    bob = await actors(h, "bob");
    ({ taskId, runId: firstRun } = await startTask(h, a.user.token, "quick"));
    await ask("1. Which database?");
    const answers = { answers: [{ question: 1, text: "PostgreSQL" }] };
    must(await h.call("POST", `/tasks/${taskId}/answers`, { token: a.user.token, body: answers, headers: { "idempotency-key": "q1" } }), 200, "answer");
    await ask("2. Which port?");
    must(await h.call("POST", `/tasks/${taskId}/cancel`, { token: a.user.token }), 200, "cancel");
    secondRun = must(await h.call("POST", `/tasks/${taskId}/start`, { token: a.user.token }), 201, "restart").body.run_id;
    await ask("3. Café?");
    otherRun = (await startTask(h, a.user.token, "quick")).runId;
    bobRun = (await startTask(h, bob.user.token, "quick")).runId;
    bobAttempt = (await claimStep(h, bob.worker.token, "only.synthesis")).attempt_id;
  });
  afterAll(async () => {
    await h.close();
  });

  const list = async (query = "", token = a.user.token, task = taskId): Promise<CallResult> =>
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

  it("returns every question of the task, open and closed, by number, without a watermark (AC5)", async () => {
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

  it("with run_id returns that run's questions and the watermark getRun reports at the same revision (AC5)", async () => {
    for (const [runId, numbers] of [
      [firstRun, [1, 2]],
      [secondRun, [3]],
      [otherRun, []],
    ] as const) {
      const reply = await list(`run_id=${runId}`, a.user.token, runId === otherRun ? await taskOf(otherRun) : taskId);
      expect(reply.status).toBe(200);
      expect(reply.body.questions.map((question: { number: number }) => question.number)).toEqual(numbers);
      const run = await h.call("GET", `/runs/${runId}`, { token: a.user.token });
      expect(reply.body.watermark).toEqual(run.body.watermark);
    }
    const upper = await list(`run_id=${secondRun.toUpperCase()}`);
    expect(upper.body.questions.map((question: { number: number }) => question.number)).toEqual([3]);
  });

  it("the watermark moves when the run changes", async () => {
    const before = (await list(`run_id=${secondRun}`)).body.watermark;
    const answers = { answers: [{ question: 3, text: "Yes" }] };
    must(await h.call("POST", `/tasks/${taskId}/answers`, { token: a.user.token, body: answers, headers: { "idempotency-key": "q3" } }), 200, "answer");
    const after = await list(`run_id=${secondRun}`);
    expect(BigInt(after.body.watermark.transition_id)).toBeGreaterThan(BigInt(before.transition_id));
    expect(after.body.questions[0]).toMatchObject({ number: 3, answer: "Yes" });
  });

  it("pages by number with an opaque cursor (AC5)", async () => {
    const seen: number[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const query: string = `limit=1${cursor === null ? "" : `&cursor=${encodeURIComponent(cursor)}`}`;
      const reply = await list(query);
      expect(reply.status).toBe(200);
      seen.push(...reply.body.questions.map((question: { number: number }) => question.number));
      cursor = reply.body.next_cursor;
      pages += 1;
    } while (cursor !== null && pages < 10);
    expect(seen).toEqual([1, 2, 3]);
    const page = await list(`run_id=${firstRun}&limit=1`);
    const next = await list(`run_id=${firstRun}&limit=1&cursor=${encodeURIComponent(page.body.next_cursor)}`);
    expect(next.body.questions.map((question: { number: number }) => question.number)).toEqual([2]);
    expect(next.body.next_cursor).toBeNull();
    expect(next.body.watermark).toEqual(page.body.watermark);
  });

  it("answers 404 and expires nothing for a foreign or missing task, or a run_id that is not a run of the task (AC6)", async () => {
    await h.expireLease(bobAttempt);
    const cases: Array<[string, string, string]> = [
      [bob.user.token, taskId, ""],
      [a.user.token, MISSING, ""],
      [a.user.token, taskId, `run_id=${otherRun}`],
      [a.user.token, taskId, `run_id=${bobRun}`],
      [a.user.token, taskId, `run_id=${MISSING}`],
      [a.user.token, await taskOf(bobRun), ""],
    ];
    for (const [token, task, query] of cases) {
      const reply = await list(query, token, task);
      expect({ task, query, status: reply.status, code: reply.body.error?.code }).toEqual({ task, query, status: 404, code: "NOT_FOUND" });
    }
    const rows = await h.db.sql`select status from attempts where attempt_id = ${bobAttempt}`;
    expect(rows[0]?.["status"]).toBe("RUNNING");
  });

  it("answers 400 to a malformed run_id, limit or cursor (AC6)", async () => {
    const bad = [
      "run_id=nope",
      "run_id=",
      "limit=0",
      "limit=101",
      "limit=x",
      "cursor=garbage",
      `cursor=${cursorOf("0")}`,
      `cursor=${cursorOf("1e3")}`,
      `cursor=${"a".repeat(201)}`,
    ];
    for (const query of bad) {
      const reply = await list(query);
      expect({ query, status: reply.status, code: reply.body.error?.code }).toEqual({ query, status: 400, code: "INVALID_REQUEST" });
    }
  });

  async function taskOf(runId: string): Promise<string> {
    const rows = await h.db.sql`select task_id from runs where run_id = ${runId}`;
    return String(rows[0]?.["task_id"]);
  }
});
