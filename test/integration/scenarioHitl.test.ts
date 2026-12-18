import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { actors, claimStep, complete, done, runDetail, startTask, stepOf, stepStatuses } from "../helpers/flow.ts";
import { createHarness, type Harness } from "../helpers/harness.ts";
import { startWebhookReceiver, type WebhookReceiver } from "../helpers/webhookReceiver.ts";

describe("HITL questions, answers and notifications", () => {
  let h: Harness;
  let receiver: WebhookReceiver;
  beforeAll(async () => {
    h = await createHarness();
    receiver = await startWebhookReceiver();
  });
  afterAll(async () => {
    await h.close();
    await receiver.close();
  });

  it("opens a question, accepts answers per question, retries the step and notifies", async () => {
    const a = await actors(h, "asker");
    const settings = await h.call("GET", "/settings", { token: a.user.token });
    await h.call("PUT", "/settings", { token: a.user.token, body: { ...settings.body, notify_webhook_url: receiver.url } });
    const { taskId, runId } = await startTask(h, a.user.token, "quick");

    const first = await claimStep(h, a.worker.token, "only.synthesis");
    const ack = await complete(h, a.worker.token, first.attempt_id, { outcome: "NEEDS_HUMAN", result_md: "1. Which database?" });
    expect(ack.body).toEqual({
      attempt_id: first.attempt_id,
      status: "NEEDS_HUMAN",
      step_status: "WAITING_FOR_HITL",
      run_status: "WAITING_FOR_HITL",
      question_number: 1,
    });
    let task = await h.call("GET", `/tasks/${taskId}`, { token: a.user.token });
    expect(task.body).toMatchObject({ status: "WAITING_FOR_HITL", reason: "WAITING_FOR_ANSWER" });
    expect(task.body.open_questions).toEqual([
      { number: 1, step_id: "only.synthesis", body: "1. Which database?", opened_at: expect.any(String), body_omitted: false, body_bytes: 18 },
    ]);
    expect((await runDetail(h, a.user.token, runId)).open_questions).toHaveLength(1);

    const noKey = await h.call("POST", `/tasks/${taskId}/answers`, { token: a.user.token, body: { answers: [{ question: 1, text: "x" }] } });
    expect(noKey.status).toBe(400);
    const body = {
      answers: [
        { question: 1, text: "PostgreSQL" },
        { question: 7, text: "?" },
      ],
    };
    const answered = await h.call("POST", `/tasks/${taskId}/answers`, { token: a.user.token, body, headers: { "idempotency-key": "k1" } });
    expect(answered.status).toBe(200);
    expect(answered.body.results).toEqual([
      { question: 1, status: 200 },
      { question: 7, status: 409, error: { code: "QUESTION_NOT_OPEN", message: expect.any(String) } },
    ]);
    const replay = await h.call("POST", `/tasks/${taskId}/answers`, { token: a.user.token, body, headers: { "idempotency-key": "k1" } });
    expect(replay.body).toEqual(answered.body);
    const conflict = await h.call("POST", `/tasks/${taskId}/answers`, {
      token: a.user.token,
      body: { answers: [{ question: 1, text: "MySQL" }] },
      headers: { "idempotency-key": "k1" },
    });
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe("IDEMPOTENCY_CONFLICT");
    const again = await h.call("POST", `/tasks/${taskId}/answers`, {
      token: a.user.token,
      body: { answers: [{ question: 1, text: "MySQL" }] },
      headers: { "idempotency-key": "k2" },
    });
    expect(again.body.results).toEqual([{ question: 1, status: 409, error: { code: "QUESTION_NOT_OPEN", message: expect.any(String) } }]);

    task = await h.call("GET", `/tasks/${taskId}`, { token: a.user.token });
    expect(task.body).toMatchObject({ status: "IN_PROGRESS", reason: null, open_questions: [] });
    const retry = await claimStep(h, a.worker.token, "only.synthesis");
    const transcript = await h.call("GET", `/attempts/${retry.attempt_id}/inputs?ref=transcript`, { token: a.worker.token });
    expect(transcript.text).toBe("# Transcript\n\n## Question #1 — only.synthesis\n\n1. Which database?\n\n### Answer\n\nPostgreSQL\n");
    const attempts = await h.call("GET", `/attempts/${retry.attempt_id}/inputs?ref=attempts`, { token: a.worker.token });
    expect(attempts.text).toBe("# Earlier attempts\n\n- Attempt 1 — NEEDS_HUMAN: -\n");
    const unlisted = await h.call("GET", `/attempts/${retry.attempt_id}/inputs?ref=plan`, { token: a.worker.token });
    expect(unlisted.status).toBe(404);
    const badRef = await h.call("GET", `/attempts/${retry.attempt_id}/inputs?ref=../etc`, { token: a.worker.token });
    expect(badRef.status).toBe(400);
    await done(h, a.worker.token, retry.attempt_id, { stage_result: "PASS" });
    expect(stepOf(await runDetail(h, a.user.token, runId), "only.synthesis").failed_attempts).toBe(0);

    await Promise.all(h.background);
    expect(receiver.received).toEqual([
      { event: "QUESTION_OPENED", task_id: taskId, run_id: runId, summary: expect.stringContaining("Question #1") },
      { event: "RUN_DONE", task_id: taskId, run_id: runId, summary: expect.stringContaining("Build the thing") },
    ]);
  });

  it("gives a restarted task's transcript the answers of its earlier runs", async () => {
    const a = await actors(h, "restarter");
    const { taskId, runId } = await startTask(h, a.user.token, "quick");
    const asking = await claimStep(h, a.worker.token, "only.synthesis");
    await complete(h, a.worker.token, asking.attempt_id, { outcome: "NEEDS_HUMAN", result_md: "Which database?" });
    await h.call("POST", `/tasks/${taskId}/answers`, {
      token: a.user.token,
      body: { answers: [{ question: 1, text: "PostgreSQL" }] },
      headers: { "idempotency-key": "restart-1" },
    });
    const blocked = await claimStep(h, a.worker.token, "only.synthesis");
    const failed = await complete(h, a.worker.token, blocked.attempt_id, { outcome: "FAILED", failure: { cause: "BLOCKED", detail: "x" }, result_md: "no" });
    expect(failed.body.run_status).toBe("FAILED");

    const restarted = await h.call("POST", `/tasks/${taskId}/start`, { token: a.user.token });
    expect(restarted.status).toBe(201);
    const first = await claimStep(h, a.worker.token, "only.synthesis");
    expect(first.run.run_id).toBe(restarted.body.run_id);
    const transcript = await h.call("GET", `/attempts/${first.attempt_id}/inputs?ref=transcript`, { token: a.worker.token });
    expect(transcript.text).toBe(
      `# Transcript\n\n# Earlier run ${runId} (FAILED)\n\n## Question #1 — only.synthesis\n\nWhich database?\n\n### Answer\n\nPostgreSQL\n\n` +
        "# This run\n\n_None._\n",
    );
  });

  it("waits only on the step that asked; the run stays RUNNING while other work is ready", async () => {
    const a = await actors(h, "waiter");
    const { runId } = await startTask(h, a.user.token);
    const plan = await claimStep(h, a.worker.token, "intake.plan");
    await done(h, a.worker.token, plan.attempt_id, { nodes: [{ id: "x", content: "x" }] });
    const check = await claimStep(h, a.worker.token, "intake.check");
    const asked = await complete(h, a.worker.token, check.attempt_id, { outcome: "NEEDS_HUMAN", result_md: "?" });
    expect(asked.body.run_status).toBe("RUNNING");
    const x = await claimStep(h, a.worker.token, "intake.x");
    const last = await done(h, a.worker.token, x.attempt_id);
    expect(last.run_status).toBe("WAITING_FOR_HITL");
    expect(stepStatuses(await runDetail(h, a.user.token, runId))).toMatchObject({ "intake.check": "WAITING_FOR_HITL", "intake.synthesis": "PENDING" });
  });

  it("replans: nodes plus a new synthesis, reserved and colliding ids rejected", async () => {
    const a = await actors(h, "replanner");
    const { runId } = await startTask(h, a.user.token);
    const plan = await claimStep(h, a.worker.token, "intake.plan");
    await done(h, a.worker.token, plan.attempt_id, { nodes: [] });
    const check = await claimStep(h, a.worker.token, "intake.check");
    await done(h, a.worker.token, check.attempt_id);
    const synthesis = await claimStep(h, a.worker.token, "intake.synthesis");
    await done(h, a.worker.token, synthesis.attempt_id, { nodes: [{ id: "fix", content: "fix it", depends_on: ["check"] }] });
    const detail = await runDetail(h, a.user.token, runId);
    expect(stepStatuses(detail)).toMatchObject({ "intake.synthesis": "DONE", "intake.fix": "READY", "intake.synthesis-1": "PENDING" });
    expect(stepOf(detail, "intake.fix").source).toBe("REPLAN");

    const fix = await claimStep(h, a.worker.token, "intake.fix");
    await done(h, a.worker.token, fix.attempt_id);
    const replanned = await claimStep(h, a.worker.token, "intake.synthesis-1");
    expect(replanned.step).toMatchObject({ source: "REPLAN", instruction_step_id: "synthesis", type: "synthesis", actions: ["review"] });
    expect(replanned.limits.replans_left).toBe(19);
    expect(replanned.inputs.map((input: { ref: string }) => input.ref)).toContain("deps/intake.synthesis");
    const reserved = await complete(h, a.worker.token, replanned.attempt_id, { outcome: "DONE", nodes: [{ id: "synthesis-9", content: "x" }] });
    expect(reserved.status).toBe(400);
    const lock = await complete(h, a.worker.token, replanned.attempt_id, { outcome: "DONE", nodes: [{ id: "lock", content: "x" }] });
    expect(lock.status).toBe(400);
    const collision = await complete(h, a.worker.token, replanned.attempt_id, { outcome: "DONE", nodes: [{ id: "fix", content: "x" }] });
    expect(collision.status).toBe(409);
    expect(collision.body.error.code).toBe("INVALID_STATE");
    const onSynthesis = await complete(h, a.worker.token, replanned.attempt_id, {
      outcome: "DONE",
      nodes: [{ id: "more", content: "x", depends_on: ["synthesis"] }],
    });
    expect(onSynthesis.status).toBe(400);
    await done(h, a.worker.token, replanned.attempt_id, { stage_result: "PASS" });
    await claimStep(h, a.worker.token, "build.plan");
  });
});
