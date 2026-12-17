// API 3.4 listTasks filters (protocol §14): task_ids, depends_on, updated_after, include_question_bodies, as_of.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { actors, claimStep, complete, createTask, type Actors } from "../helpers/flow.ts";
import { createHarness, type Harness } from "../helpers/harness.ts";
import { callTool } from "../helpers/mcp.ts";

const UNKNOWN = "00000000-0000-4000-8000-000000000000";

describe("listTasks filters", () => {
  let h: Harness;
  let a: Actors;
  let ids: string[];
  let foreign: string;

  const listed = async (query: string, token = a.user.token): Promise<string[]> => {
    const reply = await h.call("GET", `/tasks?${query}`, { token });
    expect(reply.status).toBe(200);
    return reply.body.tasks.map((task: { task_id: string }) => task.task_id);
  };

  beforeAll(async () => {
    h = await createHarness();
    a = await actors(h, "filters");
    const t0 = await createTask(h, a.user.token, "quick");
    const t1 = await createTask(h, a.user.token, "quick");
    const t2 = await createTask(h, a.user.token, "quick", { depends_on: [t0] });
    const t3 = await createTask(h, a.user.token, "quick", { depends_on: [t0, t1] });
    ids = [t0, t1, t2, t3];
    const other = await h.createUser("other");
    foreign = await createTask(h, other.token, "quick");
  });
  afterAll(async () => {
    await h.close();
  });

  it("task_ids returns only the caller's named tasks, newest first, and omits unknown and foreign ids", async () => {
    const [t0, , t2] = ids;
    expect(await listed(`task_ids=${t0},${foreign},${UNKNOWN},${t2}`)).toEqual([t2, t0]);
    expect(await listed(`task_ids=${t0},${t0}`)).toEqual([t0]);
    expect(await listed(`task_ids=${String(t2).toUpperCase()}`)).toEqual([t2]);
    expect(await listed(`task_ids=${t0},${t2}&limit=1`)).toEqual([t2]);
  });

  it("task_ids answers 400 when empty, longer than 32 or malformed", async () => {
    const bad = ["task_ids=", `task_ids=${ids[0]},`, `task_ids=,${ids[0]}`, `task_ids=${ids[0]},,${ids[1]}`, "task_ids=abc", `task_ids=${ids[0]};${ids[1]}`];
    bad.push(`task_ids=${Array.from({ length: 33 }, () => ids[0]).join(",")}`);
    for (const query of bad) {
      const reply = await h.call("GET", `/tasks?${query}`, { token: a.user.token });
      expect({ query, status: reply.status, code: reply.body.error?.code }).toEqual({ query, status: 400, code: "INVALID_REQUEST" });
    }
    expect(await listed(`task_ids=${Array.from({ length: 32 }, () => ids[0]).join(",")}`)).toEqual([ids[0]]);
  });

  it("depends_on returns the caller's dependents", async () => {
    const [t0, t1, t2, t3] = ids;
    expect(await listed(`depends_on=${t0}`)).toEqual([t3, t2]);
    expect(await listed(`depends_on=${t1}`)).toEqual([t3]);
    expect(await listed(`depends_on=${t3}`)).toEqual([]);
    expect(await listed(`depends_on=${foreign}`)).toEqual([]);
    expect((await h.call("GET", "/tasks?depends_on=nope", { token: a.user.token })).status).toBe(400);
  });

  it("updated_after returns tasks edited after the given time; as_of is the database time of the read", async () => {
    const before = await h.call("GET", "/tasks", { token: a.user.token });
    expect(Date.parse(before.body.as_of)).not.toBeNaN();
    expect(await listed(`updated_after=${encodeURIComponent(before.body.as_of)}`)).toEqual([]);
    await h.call("PATCH", `/tasks/${ids[1]}`, { token: a.user.token, body: { priority: "high" } });
    expect(await listed(`updated_after=${encodeURIComponent(before.body.as_of)}`)).toEqual([ids[1]]);
    expect(await listed(`updated_after=${encodeURIComponent(before.body.as_of)}&status=DONE`)).toEqual([]);
    for (const value of ["yesterday", "2026-13-01T00:00:00Z", ""]) {
      const reply = await h.call("GET", `/tasks?updated_after=${value}`, { token: a.user.token });
      expect({ value, status: reply.status }).toEqual({ value, status: 400 });
    }
  });

  it("updated_after is strictly after: a task updated exactly then is excluded", async () => {
    const [, , t2 = ""] = ids;
    await h.call("PATCH", `/tasks/${t2}`, { token: a.user.token, body: { priority: "low" } });
    const rows = await h.db.sql`select to_char(updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as at
      from tasks where task_id = ${t2}`;
    const exact = String(rows[0]?.["at"]);
    expect(await listed(`task_ids=${t2}&updated_after=${encodeURIComponent(exact)}`)).toEqual([]);
    const justBefore = new Date(Date.parse(exact) - 1).toISOString();
    expect(await listed(`task_ids=${t2}&updated_after=${encodeURIComponent(justBefore)}`)).toEqual([t2]);
  });

  it("include_question_bodies=false omits bodies but keeps their byte length", async () => {
    const asker = await actors(h, "asker");
    const taskId = await createTask(h, asker.user.token, "quick");
    await h.call("POST", `/tasks/${taskId}/start`, { token: asker.user.token });
    const work = await claimStep(h, asker.worker.token, "only.synthesis");
    await complete(h, asker.worker.token, work.attempt_id, { outcome: "NEEDS_HUMAN", result_md: "Café?" });
    const omitted = await h.call("GET", "/tasks?include_question_bodies=false", { token: asker.user.token });
    expect(omitted.body.tasks[0].open_questions).toEqual([expect.objectContaining({ number: 1, body: "", body_omitted: true, body_bytes: 6 })]);
    const full = await h.call("GET", "/tasks?include_question_bodies=true", { token: asker.user.token });
    expect(full.body.tasks[0].open_questions).toEqual([expect.objectContaining({ body: "Café?", body_omitted: false, body_bytes: 6 })]);
    expect((await h.call("GET", "/tasks?include_question_bodies=no", { token: asker.user.token })).status).toBe(400);
  });

  it("MCP list_tasks takes the same filters, with task_ids as an array of at most 32 UUIDs", async () => {
    const [t0, t1, t2, t3] = ids;
    const byIds = await callTool(h, a.user.token, "list_tasks", { task_ids: [t0, foreign, t2] });
    expect(byIds.body.tasks.map((task: { task_id: string }) => task.task_id)).toEqual([t2, t0]);
    expect(Date.parse(byIds.body.as_of)).not.toBeNaN();
    const dependents = await callTool(h, a.user.token, "list_tasks", { depends_on: t0 });
    expect(dependents.body.tasks.map((task: { task_id: string }) => task.task_id)).toEqual([t3, t2]);
    const later = await callTool(h, a.user.token, "list_tasks", { updated_after: "2999-01-01T00:00:00Z", include_question_bodies: false });
    expect(later.body.tasks).toEqual([]);
    for (const taskIds of [[], Array.from({ length: 33 }, () => t1), ["nope"]]) {
      const rejected = await callTool(h, a.user.token, "list_tasks", { task_ids: taskIds });
      expect({ taskIds, isError: rejected.isError }).toEqual({ taskIds, isError: true });
    }
  });
});
