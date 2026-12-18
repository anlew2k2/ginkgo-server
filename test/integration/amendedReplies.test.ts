// API 3.4 amendments of existing replies (protocol §14): run revision, stage/step/attempt fields, task and question fields.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { canonicalJson, sha256Hex } from "../../src/lib/hash.ts";
import { actors, claimStep, complete, createTask, done, releaseRun, runDetail, startTask, stepOf, type Actors } from "../helpers/flow.ts";
import { createHarness, type Harness } from "../helpers/harness.ts";

describe("API 3.4 amended replies", () => {
  let h: Harness;
  let a: Actors;
  let users = 0;
  beforeAll(async () => {
    h = await createHarness();
  });
  // Each test gets its own user and worker, so a claim never picks another test's run.
  beforeEach(async () => {
    users += 1;
    a = await actors(h, `amend-${users}`);
  });
  afterAll(async () => {
    await h.close();
  });

  async function maxIds(runId: string): Promise<{ transition_id: string; event_id: string }> {
    const rows = await h.db.sql`select
      coalesce((select max(transition_id) from transitions where run_id = ${runId}), 0)::text as transition_id,
      coalesce((select max(event_id) from events where run_id = ${runId}), 0)::text as event_id`;
    return { transition_id: String(rows[0]?.["transition_id"]), event_id: String(rows[0]?.["event_id"]) };
  }

  async function runTransitionAt(runId: string): Promise<string> {
    const rows = await h.db.sql`select at from transitions where run_id = ${runId} and entity_kind = 'run' order by transition_id desc limit 1`;
    const at = rows[0]?.["at"];
    if (!(at instanceof Date)) throw new Error("run has no transition");
    return at.toISOString();
  }

  it("getRun carries as_of and the run's watermark, stable while idle and growing with changes", async () => {
    const { runId } = await startTask(h, a.user.token, "quick");
    const first = await runDetail(h, a.user.token, runId);
    expect(first.watermark).toEqual(await maxIds(runId));
    expect(first.watermark.event_id).toBe("0");
    expect(Math.abs(Date.parse(first.as_of) - Date.now())).toBeLessThan(60_000);
    const idle = await runDetail(h, a.user.token, runId);
    expect(idle.watermark).toEqual(first.watermark);
    expect(Date.parse(idle.as_of)).toBeGreaterThanOrEqual(Date.parse(first.as_of));

    const work = await claimStep(h, a.worker.token, "only.synthesis");
    await done(h, a.worker.token, work.attempt_id, { stage_result: "PASS" });
    const after = await runDetail(h, a.user.token, runId);
    expect(after.status).toBe("DONE");
    expect(after.watermark).toEqual(await maxIds(runId));
    expect(BigInt(after.watermark.transition_id)).toBeGreaterThan(BigInt(first.watermark.transition_id));
    expect(BigInt(after.watermark.event_id)).toBeGreaterThan(0n);
  });

  it("stages, steps and attempts carry the 3.4 fields; origins cover DECLARED, PLAN and REPLAN", async () => {
    const { runId } = await startTask(h, a.user.token);
    const failed = await claimStep(h, a.worker.token, "intake.plan");
    await complete(h, a.worker.token, failed.attempt_id, { outcome: "FAILED", failure: { cause: "PROVIDER", detail: "rate limited" } });
    const plan = await claimStep(h, a.worker.token, "intake.plan");
    await done(h, a.worker.token, plan.attempt_id, { nodes: [{ id: "a", content: "do a" }] });
    for (const stepId of ["intake.check", "intake.a"]) await done(h, a.worker.token, (await claimStep(h, a.worker.token, stepId)).attempt_id);
    const synthesis = await claimStep(h, a.worker.token, "intake.synthesis");
    await done(h, a.worker.token, synthesis.attempt_id, { nodes: [{ id: "x", content: "do x" }] });

    const detail = await runDetail(h, a.user.token, runId);
    expect(detail.stages[0]).toMatchObject({ stage_id: "intake", status: "RUNNING", closed_at: null, result_kind: "none" });
    expect(Date.parse(detail.stages[0].opened_at)).not.toBeNaN();
    expect(stepOf(detail, "intake.plan")).toMatchObject({
      ordinal: 0,
      source: "DECLARED",
      instruction_step_id: "plan",
      origin_step_id: null,
      result_attempt_id: plan.attempt_id,
    });
    expect(stepOf(detail, "intake.check")).toMatchObject({ origin_step_id: null, instruction_step_id: "check" });
    expect(stepOf(detail, "intake.a")).toMatchObject({ source: "PLAN", origin_step_id: "intake.plan", instruction_step_id: null });
    expect(stepOf(detail, "intake.x")).toMatchObject({ source: "REPLAN", origin_step_id: "intake.synthesis", result_attempt_id: null });
    expect(stepOf(detail, "intake.synthesis-1")).toMatchObject({
      type: "synthesis",
      source: "REPLAN",
      origin_step_id: "intake.synthesis",
      instruction_step_id: "synthesis",
    });
    const step = stepOf(detail, "intake.a");
    expect(Date.parse(step.updated_at)).toBeGreaterThanOrEqual(Date.parse(step.created_at));
    const planAttempts = detail.attempts.filter((attempt: { step_id: string }) => attempt.step_id === "intake.plan");
    expect(planAttempts.map((attempt: { attempt_id: string; number: number }) => [attempt.attempt_id, attempt.number])).toEqual([
      [failed.attempt_id, 1],
      [plan.attempt_id, 2],
    ]);
    expect(detail.attempts.every((attempt: { released_by: unknown }) => attempt.released_by === null)).toBe(true);
    expect(JSON.stringify(detail)).not.toContain("result_md");
    expect(JSON.stringify(detail)).not.toContain("do a");

    await done(h, a.worker.token, (await claimStep(h, a.worker.token, "intake.x")).attempt_id);
    await done(h, a.worker.token, (await claimStep(h, a.worker.token, "intake.synthesis-1")).attempt_id, { stage_result: "PASS" });
    const closed = await runDetail(h, a.user.token, runId);
    expect(closed.stages[0]).toMatchObject({ status: "PASS", result_kind: "synthesis" });
    expect(Date.parse(closed.stages[0].closed_at)).toBeGreaterThanOrEqual(Date.parse(closed.stages[0].opened_at));
    expect(closed.stages[1]).toMatchObject({ stage_id: "build", status: "RUNNING", closed_at: null, result_kind: "none" });
  });

  it("a BLOCKED stage reports blocked_report and a user release fills released_by", async () => {
    const blocked = await startTask(h, a.user.token, "quick");
    const work = await claimStep(h, a.worker.token, "only.synthesis");
    await complete(h, a.worker.token, work.attempt_id, { outcome: "FAILED", failure: { cause: "BLOCKED", detail: "no" }, result_md: "report" });
    const failedRun = await runDetail(h, a.user.token, blocked.runId);
    expect(failedRun.stages[0]).toMatchObject({ status: "FAILED", result_kind: "blocked_report" });

    const released = await startTask(h, a.user.token, "quick");
    const running = await claimStep(h, a.worker.token, "only.synthesis");
    expect((await releaseRun(h, a.user.token, released.runId, { reason: "worker is gone" })).status).toBe(200);
    const detail = await runDetail(h, a.user.token, released.runId);
    expect(detail.attempts[0]).toMatchObject({ attempt_id: running.attempt_id, status: "CANCELLED", released_by: "user", release_reason: "worker is gone" });
  });

  it("tasks carry status_since and latest_run_workflow_version on create, get, list, update, start and cancel", async () => {
    const created = await h.call("POST", "/tasks", { token: a.user.token, body: { content: "Fields", workflow: "quick" } });
    expect(created.body).toMatchObject({ status_since: created.body.created_at, latest_run_workflow_version: null });
    const taskId = created.body.task_id;
    const patched = await h.call("PATCH", `/tasks/${taskId}`, { token: a.user.token, body: { priority: "high" } });
    expect(patched.body).toMatchObject({ status_since: created.body.created_at, latest_run_workflow_version: null });

    const started = await h.call("POST", `/tasks/${taskId}/start`, { token: a.user.token });
    const runId = started.body.run_id;
    const got = await h.call("GET", `/tasks/${taskId}`, { token: a.user.token });
    expect(got.body).toMatchObject({ status: "IN_PROGRESS", status_since: await runTransitionAt(runId), latest_run_workflow_version: "v1.0.0" });

    await h.call("POST", `/tasks/${taskId}/cancel`, { token: a.user.token });
    const listed = await h.call("GET", "/tasks", { token: a.user.token });
    const item = listed.body.tasks.find((task: { task_id: string }) => task.task_id === taskId);
    expect(item.status).toBe("CANCELLED");
    expect(item.status_since).toBe(await runTransitionAt(runId));
    expect(Date.parse(item.status_since)).toBeGreaterThan(Date.parse(got.body.status_since));
  });

  it("open questions in tasks and runs carry body_omitted false and the UTF-8 body_bytes", async () => {
    const { taskId, runId } = await startTask(h, a.user.token, "quick");
    const work = await claimStep(h, a.worker.token, "only.synthesis");
    await complete(h, a.worker.token, work.attempt_id, { outcome: "NEEDS_HUMAN", result_md: "Café?" });
    const task = await h.call("GET", `/tasks/${taskId}`, { token: a.user.token });
    expect(task.body.open_questions).toEqual([expect.objectContaining({ number: 1, body: "Café?", body_omitted: false, body_bytes: 6 })]);
    const run = await runDetail(h, a.user.token, runId);
    expect(run.open_questions).toEqual([expect.objectContaining({ number: 1, body: "Café?", body_omitted: false, body_bytes: 6 })]);
  });

  it("replays a createTask body stored by API 3.3 as a valid 3.4 Task", async () => {
    const taskId = await createTask(h, a.user.token, "quick");
    const input = { content: "Stored by 3.3", workflow: "quick", priority: "medium", depends_on: null, size: null };
    const stored = {
      task_id: taskId,
      content: "Stored by 3.3",
      priority: "medium",
      workflow: "quick",
      status: "TODO",
      reason: null,
      open_questions: [],
      latest_run_id: null,
      depends_on: [],
      size: null,
      created_at: "2026-12-01T10:00:00.000Z",
      updated_at: "2026-12-01T10:00:00.000Z",
    };
    await h.db.sql`insert into idempotency_keys (user_id, operation, key, request_hash, status, body)
      values (${a.user.userId}, 'createTask', 'stored-3.3', ${sha256Hex(canonicalJson(input))}, 201, ${h.db.sql.json(stored)}::jsonb)`;
    const replay = await h.call("POST", "/tasks", {
      token: a.user.token,
      body: { content: "Stored by 3.3", workflow: "quick" },
      headers: { "idempotency-key": "stored-3.3" },
    });
    expect(replay.status).toBe(201);
    expect(replay.body).toEqual({ ...stored, status_since: "2026-12-01T10:00:00.000Z", latest_run_workflow_version: null });
  });

  it("replays a stored 3.3 body whose open question lacks body_omitted and body_bytes", async () => {
    const taskId = await createTask(h, a.user.token, "quick");
    const input = { content: "Stored with a question", workflow: "quick", priority: "medium", depends_on: null, size: null };
    const question = { number: 1, step_id: "only.synthesis", body: "Café?", opened_at: "2026-12-01T10:05:00.000Z" };
    const stored = {
      task_id: taskId,
      content: "Stored with a question",
      priority: "medium",
      workflow: "quick",
      status: "WAITING_FOR_HITL",
      reason: "WAITING_FOR_ANSWER",
      open_questions: [question],
      latest_run_id: null,
      depends_on: [],
      size: null,
      created_at: "2026-12-01T10:00:00.000Z",
      updated_at: "2026-12-01T10:00:00.000Z",
    };
    await h.db.sql`insert into idempotency_keys (user_id, operation, key, request_hash, status, body)
      values (${a.user.userId}, 'createTask', 'stored-3.3-question', ${sha256Hex(canonicalJson(input))}, 201, ${h.db.sql.json(stored)}::jsonb)`;
    const replay = await h.call("POST", "/tasks", {
      token: a.user.token,
      body: { content: "Stored with a question", workflow: "quick" },
      headers: { "idempotency-key": "stored-3.3-question" },
    });
    expect(replay.status).toBe(201);
    expect(replay.body.open_questions).toEqual([{ ...question, body_omitted: false, body_bytes: 6 }]);
  });

  it("the watermark's event_id is the run's latest event when the run has several", async () => {
    const { taskId, runId } = await startTask(h, a.user.token, "quick");
    const asking = await claimStep(h, a.worker.token, "only.synthesis");
    await complete(h, a.worker.token, asking.attempt_id, { outcome: "NEEDS_HUMAN", result_md: "Which database?" });
    const answered = await h.call("POST", `/tasks/${taskId}/answers`, {
      token: a.user.token,
      body: { answers: [{ question: 1, text: "PostgreSQL" }] },
      headers: { "idempotency-key": "watermark-events" },
    });
    expect(answered.status).toBe(200);
    const work = await claimStep(h, a.worker.token, "only.synthesis");
    await done(h, a.worker.token, work.attempt_id, { stage_result: "PASS" });

    const rows = await h.db.sql`select event_id::text as event_id, kind from events where run_id = ${runId} order by event_id`;
    // Waiting for the answer also returns the run to the pool (RUN_RELEASED by hitl).
    expect(rows.map((row) => row["kind"])).toEqual(["QUESTION_OPENED", "RUN_RELEASED", "RUN_DONE"]);
    const detail = await runDetail(h, a.user.token, runId);
    expect(detail.watermark).toEqual(await maxIds(runId));
    expect(detail.watermark.event_id).toBe(String(rows[2]?.["event_id"]));
    expect(BigInt(detail.watermark.event_id)).toBeGreaterThan(BigInt(String(rows[0]?.["event_id"])));
  });
});
