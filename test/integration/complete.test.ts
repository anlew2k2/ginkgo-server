import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { actors, claimStep, complete, startTask, WORKSPACE } from "../helpers/flow.ts";
import { createHarness, type Harness } from "../helpers/harness.ts";

describe("complete: idempotency, closing rules, shape rules and size", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => {
    await h.close();
  });

  it("replays the same body and rejects another body with ATTEMPT_CLOSED", async () => {
    const a = await actors(h, "replayer");
    await startTask(h, a.user.token, "quick");
    const work = await claimStep(h, a.worker.token, "only.synthesis");
    const body = {
      outcome: "DONE",
      stage_result: "PASS",
      result_md: "ok",
      usage: { provider: "claude", model: null, input_tokens: 10, output_tokens: 5, cached_tokens: 0 },
    };
    const first = await complete(h, a.worker.token, work.attempt_id, body);
    expect(first.status).toBe(200);
    const replay = await complete(h, a.worker.token, work.attempt_id, body);
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual(first.body);
    const different = await complete(h, a.worker.token, work.attempt_id, { ...body, result_md: "changed" });
    expect(different.status).toBe(409);
    expect(different.body.error.code).toBe("ATTEMPT_CLOSED");
    const detail = await h.call("GET", `/runs/${work.run.run_id}`, { token: a.user.token });
    expect(detail.body.attempts[0]).toMatchObject({
      status: "DONE",
      worker_name: "replayer-worker",
      worker_version: "0.1.0-test",
      workflow_version: "v1.0.0",
      usage: body.usage,
      failure: null,
    });
  });

  it("leaves the attempt RUNNING after a rejected complete and accepts the follow-up", async () => {
    const a = await actors(h, "shapes");
    await startTask(h, a.user.token, "quick");
    const work = await claimStep(h, a.worker.token, "only.synthesis");
    const both = await complete(h, a.worker.token, work.attempt_id, { outcome: "DONE" });
    expect(both.status).toBe(400);
    const unknownField = await complete(h, a.worker.token, work.attempt_id, { outcome: "DONE", stage_result: "PASS", extra: true });
    expect(unknownField.status).toBe(400);
    const noIntent = await complete(h, a.worker.token, work.attempt_id, { outcome: "DONE", stage_result: "PASS", workspace: WORKSPACE });
    expect(noIntent.status).toBe(400);
    const beat = await h.call("POST", `/attempts/${work.attempt_id}/heartbeat`, { token: a.worker.token });
    expect(beat.status).toBe(200);
    expect(beat.body.cancel_requested).toBe(false);
    const invalid = await complete(h, a.worker.token, work.attempt_id, { outcome: "FAILED", failure: { cause: "INVALID_OUTPUT", detail: "rejected" } });
    expect(invalid.body).toMatchObject({ status: "FAILED", step_status: "READY" });
  });

  it("answers 413 PAYLOAD_TOO_LARGE above 4 MiB and keeps the lease", async () => {
    const a = await actors(h, "large");
    await startTask(h, a.user.token, "quick");
    const work = await claimStep(h, a.worker.token, "only.synthesis");
    const rawBody = JSON.stringify({ outcome: "DONE", stage_result: "PASS", workflow_version: "v1.0.0", result_md: "x".repeat(4 * 1024 * 1024) });
    const tooLarge = await h.call("POST", `/attempts/${work.attempt_id}/complete`, { token: a.worker.token, rawBody });
    expect(tooLarge.status).toBe(413);
    expect(tooLarge.body.error.code).toBe("PAYLOAD_TOO_LARGE");
    const beat = await h.call("POST", `/attempts/${work.attempt_id}/heartbeat`, { token: a.worker.token });
    expect(beat.status).toBe(200);
  });

  it("keeps attempts private to their worker and requires X-WORKER-VERSION", async () => {
    const a = await actors(h, "owner");
    const intruder = await h.createWorker(a.user.userId, "intruder");
    await startTask(h, a.user.token, "quick");
    const work = await claimStep(h, a.worker.token, "only.synthesis");
    const foreign = await h.call("POST", `/attempts/${work.attempt_id}/heartbeat`, { token: intruder.token });
    expect(foreign.status).toBe(404);
    const foreignInput = await h.call("GET", `/attempts/${work.attempt_id}/inputs?ref=task`, { token: intruder.token });
    expect(foreignInput.status).toBe(404);
    const unknown = await h.call("POST", `/attempts/00000000-0000-4000-8000-000000000000/heartbeat`, { token: a.worker.token });
    expect(unknown.status).toBe(404);
    const noVersion = await h.call("POST", `/attempts/${work.attempt_id}/heartbeat`, { token: a.worker.token, workerVersion: null });
    expect(noVersion.status).toBe(400);
    expect((await h.call("POST", "/attempts/not-a-uuid/heartbeat", { token: a.worker.token })).status).toBe(400);
    const task = await h.call("GET", `/attempts/${work.attempt_id}/inputs?ref=task`, { token: a.worker.token });
    expect(task.text).toBe("# Build the thing\n\nDetails.");
  });

  it("records intents: synthesis only, idempotent, last one wins, refused once a workspace exists", async () => {
    const a = await actors(h, "intents");
    await startTask(h, a.user.token, "simple");
    const plan = await claimStep(h, a.worker.token, "intake.plan");
    const fromPlan = await h.call("POST", `/attempts/${plan.attempt_id}/intents`, { token: a.worker.token, body: WORKSPACE });
    expect(fromPlan.status).toBe(409);
    await complete(h, a.worker.token, plan.attempt_id, { outcome: "DONE", nodes: [] });
    const check = await claimStep(h, a.worker.token, "intake.check");
    await complete(h, a.worker.token, check.attempt_id, { outcome: "NO_OP" });
    const synthesis = await claimStep(h, a.worker.token, "intake.synthesis");
    const bad = await h.call("POST", `/attempts/${synthesis.attempt_id}/intents`, {
      token: a.worker.token,
      body: { ...WORKSPACE, integration_branch: "ginkgo/x" },
    });
    expect(bad.status).toBe(400);
    const first = await h.call("POST", `/attempts/${synthesis.attempt_id}/intents`, { token: a.worker.token, body: WORKSPACE });
    const same = await h.call("POST", `/attempts/${synthesis.attempt_id}/intents`, { token: a.worker.token, body: WORKSPACE });
    expect(same.body).toEqual(first.body);
    expect(first.body).toMatchObject({ ...WORKSPACE, step_id: "intake.synthesis" });
    const changed = { ...WORKSPACE, integration_branch: "feature/other" };
    const last = await h.call("POST", `/attempts/${synthesis.attempt_id}/intents`, { token: a.worker.token, body: changed });
    expect(last.body.integration_branch).toBe("feature/other");
    const stale = await complete(h, a.worker.token, synthesis.attempt_id, { outcome: "DONE", stage_result: "PASS", workspace: WORKSPACE });
    expect(stale.status).toBe(400);
    const accepted = await complete(h, a.worker.token, synthesis.attempt_id, { outcome: "DONE", stage_result: "PASS", workspace: changed });
    expect(accepted.status).toBe(200);
    const next = await claimStep(h, a.worker.token, "build.plan");
    expect(next.run.workspace).toEqual({ ...changed, integration_head: WORKSPACE.base_commit });
    await complete(h, a.worker.token, next.attempt_id, { outcome: "DONE", nodes: [] });
    const buildSynthesis = await claimStep(h, a.worker.token, "build.synthesis");
    const refused = await h.call("POST", `/attempts/${buildSynthesis.attempt_id}/intents`, { token: a.worker.token, body: WORKSPACE });
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe("WORKSPACE_ALREADY_SET");
    const twice = await complete(h, a.worker.token, buildSynthesis.attempt_id, { outcome: "DONE", stage_result: "PASS", workspace: WORKSPACE });
    expect(twice.status).toBe(409);
    expect(twice.body.error.code).toBe("WORKSPACE_ALREADY_SET");
  });
});
