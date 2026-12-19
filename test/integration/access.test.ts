import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { actors, claimStep, createTask, startTask, type Actors } from "../helpers/flow.ts";
import { createHarness, type Harness } from "../helpers/harness.ts";

describe("authentication, tenancy, meta and routing", () => {
  let h: Harness;
  let alice: Actors;
  let bob: Actors;
  beforeAll(async () => {
    h = await createHarness();
    alice = await actors(h, "alice");
    bob = await actors(h, "bob");
  });
  afterAll(async () => {
    await h.close();
  });

  it("serves /meta without a token", async () => {
    const meta = await h.call("GET", "/meta");
    expect(meta.status).toBe(200);
    expect(meta.body).toEqual({ api_version: "3.5", server_commit: "test-commit", workflows_url: h.site.url });
  });

  it("rejects missing, unknown and wrong-kind tokens with 401", async () => {
    expect((await h.call("GET", "/tasks")).status).toBe(401);
    expect((await h.call("GET", "/tasks", { token: "gk_u_unknown" })).status).toBe(401);
    expect((await h.call("GET", "/tasks", { token: alice.worker.token })).status).toBe(401);
    const asUser = await h.call("POST", "/claims", { token: alice.user.token, body: { mode: "share" } });
    expect(asUser.status).toBe(401);
    expect(asUser.body.error.code).toBe("UNAUTHORIZED");
    const malformed = await h.call("GET", "/settings", { headers: { authorization: "Basic abc" } });
    expect(malformed.status).toBe(401);
  });

  it("hides other users' tasks and runs behind 404", async () => {
    const { taskId, runId } = await startTask(h, alice.user.token, "quick");
    const asBob = { token: bob.user.token };
    expect((await h.call("GET", `/tasks/${taskId}`, asBob)).status).toBe(404);
    expect((await h.call("PATCH", `/tasks/${taskId}`, { ...asBob, body: { priority: "high" } })).status).toBe(404);
    expect((await h.call("POST", `/tasks/${taskId}/start`, asBob)).status).toBe(404);
    expect((await h.call("POST", `/tasks/${taskId}/cancel`, asBob)).status).toBe(404);
    expect((await h.call("GET", `/tasks/${taskId}/runs`, asBob)).status).toBe(404);
    expect((await h.call("GET", `/runs/${runId}`, asBob)).status).toBe(404);
    expect((await h.call("GET", `/runs/${runId}/result`, asBob)).status).toBe(404);
    expect((await h.call("POST", `/runs/${runId}/release`, asBob)).status).toBe(404);
    const answers = await h.call("POST", `/tasks/${taskId}/answers`, {
      ...asBob,
      body: { answers: [{ question: 1, text: "x" }] },
      headers: { "idempotency-key": "x" },
    });
    expect(answers.status).toBe(404);
    const listed = await h.call("GET", "/tasks", asBob);
    expect(listed.body.tasks.map((task: { task_id: string }) => task.task_id)).not.toContain(taskId);
    expect((await h.call("GET", "/tasks/not-a-uuid", asBob)).status).toBe(404);
  });

  it("answers unknown routes with 404 NOT_FOUND", async () => {
    const missing = await h.app.fetch(new Request("http://server.test/api/v1/nope"));
    expect(missing.status).toBe(404);
    const other = await h.app.fetch(new Request("http://server.test/elsewhere"));
    expect(other.status).toBe(404);
    expect(await other.json()).toMatchObject({ error: { code: "NOT_FOUND" } });
  });

  it("filters claims by mode: personal sees own tasks, share sees everyone's", async () => {
    const carol = await actors(h, "carol");
    const dave = await actors(h, "dave");
    await startTask(h, carol.user.token, "quick");
    const personal = await h.call("POST", "/claims", { token: dave.worker.token, body: { mode: "personal" } });
    expect(personal.status).toBe(204);
    const shared = await h.call("POST", "/claims", { token: dave.worker.token, body: { mode: "share" } });
    expect(shared.status).toBe(200);
    expect(shared.body.run.task_id).toBeDefined();
    const badMode = await h.call("POST", "/claims", { token: dave.worker.token, body: { mode: "everyone" } });
    expect(badMode.status).toBe(400);
  });
});

describe("tasks, settings and idempotency keys", () => {
  let h: Harness;
  let a: Actors;
  beforeAll(async () => {
    h = await createHarness();
    a = await actors(h, "erin");
  });
  afterAll(async () => {
    await h.close();
  });

  it("validates task creation and lists workflow slugs for unknown ones", async () => {
    const unknown = await h.call("POST", "/tasks", { token: a.user.token, body: { content: "x", workflow: "nope" } });
    expect(unknown.status).toBe(400);
    expect(unknown.body.error).toMatchObject({ code: "WORKFLOW_UNKNOWN", details: { slugs: ["simple", "quick"] } });
    const missing = await h.call("POST", "/tasks", { token: a.user.token, body: { content: "x" } });
    expect(missing.body.error.code).toBe("INVALID_REQUEST");
    const extra = await h.call("POST", "/tasks", { token: a.user.token, body: { content: "x", workflow: "quick", user_id: "me" } });
    expect(extra.status).toBe(400);
    const notJson = await h.call("POST", "/tasks", { token: a.user.token, rawBody: "{nope" });
    expect(notJson.status).toBe(400);
    const created = await h.call("POST", "/tasks", { token: a.user.token, body: { content: "x", workflow: "quick" } });
    expect(created.body).toMatchObject({ priority: "medium", status: "TODO", reason: null, latest_run_id: null, workflow: "quick" });
  });

  it("replays creation with the same Idempotency-Key and rejects a different body", async () => {
    const body = { content: "Idempotent", workflow: "quick", priority: "high" };
    const headers = { "idempotency-key": "create-1" };
    const first = await h.call("POST", "/tasks", { token: a.user.token, body, headers });
    const second = await h.call("POST", "/tasks", { token: a.user.token, body, headers });
    expect(second.status).toBe(201);
    expect(second.body.task_id).toBe(first.body.task_id);
    const other = await h.call("POST", "/tasks", { token: a.user.token, body: { ...body, content: "Other" }, headers });
    expect(other.status).toBe(409);
    expect(other.body.error.code).toBe("IDEMPOTENCY_CONFLICT");
    const parallel = await Promise.all(
      [1, 2, 3].map(async () => h.call("POST", "/tasks", { token: a.user.token, body, headers: { "idempotency-key": "create-2" } })),
    );
    expect(new Set(parallel.map((result) => result.body.task_id)).size).toBe(1);
  });

  it("updates tasks only while allowed", async () => {
    const taskId = await createTask(h, a.user.token, "quick");
    const patched = await h.call("PATCH", `/tasks/${taskId}`, { token: a.user.token, body: { content: "New", priority: "low", workflow: "simple" } });
    expect(patched.body).toMatchObject({ content: "New", priority: "low", workflow: "simple" });
    expect((await h.call("PATCH", `/tasks/${taskId}`, { token: a.user.token, body: {} })).status).toBe(400);
    expect((await h.call("PATCH", `/tasks/${taskId}`, { token: a.user.token, body: { workflow: "nope" } })).status).toBe(400);
    await h.call("POST", `/tasks/${taskId}/start`, { token: a.user.token });
    const active = await h.call("PATCH", `/tasks/${taskId}`, { token: a.user.token, body: { priority: "high" } });
    expect(active.status).toBe(409);
    await h.call("POST", `/tasks/${taskId}/cancel`, { token: a.user.token });
    expect((await h.call("PATCH", `/tasks/${taskId}`, { token: a.user.token, body: { priority: "high" } })).status).toBe(200);
    const workflow = await h.call("PATCH", `/tasks/${taskId}`, { token: a.user.token, body: { workflow: "quick" } });
    expect(workflow.status).toBe(409);
    expect(workflow.body.error.code).toBe("INVALID_STATE");
  });

  it("lists tasks newest first with status filter and cursor pagination", async () => {
    const user = await h.createUser("lister");
    const ids: string[] = [];
    for (let index = 0; index < 5; index += 1) ids.push(await createTask(h, user.token, "quick"));
    await h.call("POST", `/tasks/${ids[1]}/start`, { token: user.token });
    const page1 = await h.call("GET", "/tasks?limit=2", { token: user.token });
    expect(page1.body.tasks.map((task: { task_id: string }) => task.task_id)).toEqual([ids[4], ids[3]]);
    const page2 = await h.call("GET", `/tasks?limit=2&cursor=${page1.body.next_cursor}`, { token: user.token });
    expect(page2.body.tasks.map((task: { task_id: string }) => task.task_id)).toEqual([ids[2], ids[1]]);
    const page3 = await h.call("GET", `/tasks?limit=2&cursor=${page2.body.next_cursor}`, { token: user.token });
    expect(page3.body).toMatchObject({ tasks: [{ task_id: ids[0] }], next_cursor: null });
    const running = await h.call("GET", "/tasks?status=IN_PROGRESS", { token: user.token });
    expect(running.body.tasks.map((task: { task_id: string }) => task.task_id)).toEqual([ids[1]]);
    expect((await h.call("GET", "/tasks?limit=0", { token: user.token })).status).toBe(400);
    expect((await h.call("GET", "/tasks?status=BOGUS", { token: user.token })).status).toBe(400);
    expect((await h.call("GET", "/tasks?cursor=@@@", { token: user.token })).status).toBe(400);
  });

  it("versions settings and pins limits into new runs", async () => {
    const user = await h.createUser("settings");
    const worker = await h.createWorker(user.userId, "settings-worker");
    const initial = await h.call("GET", "/settings", { token: user.token });
    expect(initial.body).toEqual({
      version: 1,
      step_attempts: 2,
      infra_attempts: 6,
      max_plan_steps: 50,
      max_replans: 20,
      step_timeout_minutes: 90,
      notify_webhook_url: null,
    });
    const update = { ...initial.body, step_attempts: 4, max_replans: 1, notify_webhook_url: "https://hooks.example.com/x" };
    const saved = await h.call("PUT", "/settings", { token: user.token, body: update });
    expect(saved.body).toMatchObject({ version: 2, step_attempts: 4 });
    const stale = await h.call("PUT", "/settings", { token: user.token, body: update });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe("VERSION_CONFLICT");
    const ftp = await h.call("PUT", "/settings", { token: user.token, body: { ...update, version: 2, notify_webhook_url: "ftp://x" } });
    expect(ftp.status).toBe(400);
    const range = await h.call("PUT", "/settings", { token: user.token, body: { ...update, version: 2, step_attempts: 11 } });
    expect(range.status).toBe(400);
    // NG13: the replan quota ranges from 0 to 50.
    expect((await h.call("PUT", "/settings", { token: user.token, body: { ...update, version: 2, max_replans: 51 } })).status).toBe(400);
    expect((await h.call("PUT", "/settings", { token: user.token, body: { ...update, version: 2, max_replans: -1 } })).status).toBe(400);
    const most = await h.call("PUT", "/settings", { token: user.token, body: { ...update, version: 2, max_replans: 50 } });
    expect(most.body).toMatchObject({ version: 3, max_replans: 50 });
    const fewest = await h.call("PUT", "/settings", { token: user.token, body: { ...update, version: 3, max_replans: 0 } });
    expect(fewest.body).toMatchObject({ version: 4, max_replans: 0 });
    await h.call("PUT", "/settings", { token: user.token, body: { ...update, version: 4 } });
    await expect(h.db.sql`update settings set max_replans = 51 where user_id = ${user.userId}`).rejects.toThrow(/max_replans/);
    const { runId } = await startTask(h, user.token, "quick");
    const run = await h.call("GET", `/runs/${runId}`, { token: user.token });
    expect(run.body.limits).toEqual({ step_attempts: 4, infra_attempts: 6, max_plan_steps: 50, max_replans: 1, step_timeout_minutes: 90 });
    const work = await claimStep(h, worker.token, "only.synthesis");
    expect(work.limits).toEqual({ max_plan_steps: 50, replans_left: 1, step_timeout_minutes: 90 });
  });
});
