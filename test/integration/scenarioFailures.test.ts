import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { actors, claim, claimStep, complete, done, runDetail, startTask, stepOf, stepStatuses } from "../helpers/flow.ts";
import { createHarness, type Harness } from "../helpers/harness.ts";

describe("lease expiry, failure counting and cancel", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => {
    await h.close();
  });

  it("counts lease loss, exhausts attempts, fails the run and tells other attempts to stop", async () => {
    const a = await actors(h, "leases");
    const w = a.worker.token;
    const { taskId, runId } = await startTask(h, a.user.token);
    const plan = await claimStep(h, w, "intake.plan");
    await done(h, w, plan.attempt_id, { nodes: [{ id: "a", content: "a" }] });
    const first = await claimStep(h, w, "intake.check");
    await h.expireLease(first.attempt_id);

    const second = await claimStep(h, w, "intake.check");
    const lostBeat = await h.call("POST", `/attempts/${first.attempt_id}/heartbeat`, { token: w });
    expect(lostBeat.status).toBe(409);
    expect(lostBeat.body.error.code).toBe("LEASE_LOST");
    const lostComplete = await done(h, w, second.attempt_id).then(() => complete(h, w, first.attempt_id, { outcome: "DONE" }));
    expect(lostComplete.status).toBe(409);
    expect(lostComplete.body.error.code).toBe("LEASE_LOST");

    const nodeA = await claimStep(h, w, "intake.a");
    const attempts = await h.call("GET", `/attempts/${nodeA.attempt_id}/inputs?ref=attempts`, { token: w });
    expect(attempts.text).toBe("# Earlier attempts\n\n_None._\n");
    const failure = await complete(h, w, nodeA.attempt_id, { outcome: "FAILED", failure: { cause: "PROVIDER", detail: "rate limited" } });
    expect(failure.body).toMatchObject({ status: "FAILED", step_status: "READY", run_status: "RUNNING" });
    const retryA = await claimStep(h, w, "intake.a");
    const earlier = await h.call("GET", `/attempts/${retryA.attempt_id}/inputs?ref=attempts`, { token: w });
    expect(earlier.text).toBe("# Earlier attempts\n\n- Attempt 1 — FAILED (PROVIDER): rate limited\n");
    const synthesisWaits = await claim(h, w);
    expect(synthesisWaits).toBeNull();

    let detail = await runDetail(h, a.user.token, runId);
    expect(stepOf(detail, "intake.check").failed_attempts).toBe(1);
    expect(detail.attempts.map((attempt: { status: string }) => attempt.status)).toContain("LEASE_LOST");

    const other = await startTask(h, a.user.token, "simple");
    const otherPlan = await claimStep(h, w, "intake.plan");
    expect(otherPlan.run.run_id).toBe(other.runId);

    await h.expireLease(retryA.attempt_id);
    detail = await runDetail(h, a.user.token, runId);
    expect(detail).toMatchObject({ status: "FAILED", reason: "STEP_ATTEMPTS_EXHAUSTED" });
    expect(stepStatuses(detail)).toMatchObject({ "intake.a": "FAILED", "intake.synthesis": "CANCELLED" });
    expect(stepOf(detail, "intake.a").failed_attempts).toBe(2);
    const task = await h.call("GET", `/tasks/${taskId}`, { token: a.user.token });
    expect(task.body).toMatchObject({ status: "FAILED", reason: "STEP_ATTEMPTS_EXHAUSTED" });

    const restarted = await h.call("POST", `/tasks/${taskId}/start`, { token: a.user.token });
    expect(restarted.status).toBe(201);
    expect(restarted.body.run_id).not.toBe(runId);
    const runs = await h.call("GET", `/tasks/${taskId}/runs`, { token: a.user.token });
    expect(runs.body.runs.map((run: { run_id: string }) => run.run_id)).toEqual([restarted.body.run_id, runId]);
  });

  it("sends cancel_requested to running attempts of a run that failed elsewhere", async () => {
    const a = await actors(h, "fanout");
    const w = a.worker.token;
    const { runId } = await startTask(h, a.user.token);
    const plan = await claimStep(h, w, "intake.plan");
    await done(h, w, plan.attempt_id, { nodes: [{ id: "x", content: "x" }] });
    const check = await claimStep(h, w, "intake.check");
    const x = await claimStep(h, w, "intake.x");
    await complete(h, w, check.attempt_id, { outcome: "FAILED", failure: { cause: "TIMEOUT", detail: "slow" } });
    const check2 = await claimStep(h, w, "intake.check");
    const ack = await complete(h, w, check2.attempt_id, { outcome: "FAILED", failure: { cause: "INVALID_OUTPUT", detail: "bad json" } });
    expect(ack.body).toMatchObject({ step_status: "FAILED", run_status: "FAILED" });
    const beat = await h.call("POST", `/attempts/${x.attempt_id}/heartbeat`, { token: w });
    expect(beat.status).toBe(200);
    expect(beat.body.cancel_requested).toBe(true);
    const late = await done(h, w, x.attempt_id);
    expect(late).toMatchObject({ status: "DONE", step_status: "CANCELLED", run_status: "FAILED" });
    expect((await runDetail(h, a.user.token, runId)).status).toBe("FAILED");
  });

  it("cancels: CANCELLING while attempts run, CANCELLED when they stop", async () => {
    const a = await actors(h, "canceller");
    const w = a.worker.token;
    const { taskId, runId } = await startTask(h, a.user.token);
    const plan = await claimStep(h, w, "intake.plan");
    const cancelled = await h.call("POST", `/tasks/${taskId}/cancel`, { token: a.user.token });
    expect(cancelled.status).toBe(200);
    expect(cancelled.body).toMatchObject({ status: "CANCELLING", reason: "CANCELLED_BY_USER" });
    expect(stepStatuses(await runDetail(h, a.user.token, runId))).toEqual({
      "intake.plan": "RUNNING",
      "intake.check": "CANCELLED",
      "intake.synthesis": "CANCELLED",
    });
    const twice = await h.call("POST", `/tasks/${taskId}/cancel`, { token: a.user.token });
    expect(twice.body.status).toBe("CANCELLING");
    expect((await h.call("GET", `/tasks/${taskId}`, { token: a.user.token })).body).toMatchObject({ status: "CANCELLING" });
    const beat = await h.call("POST", `/attempts/${plan.attempt_id}/heartbeat`, { token: w });
    expect(beat.body.cancel_requested).toBe(true);
    expect(await claim(h, w)).toBeNull();
    const ack = await done(h, w, plan.attempt_id, { nodes: [{ id: "ignored", content: "x" }] });
    expect(ack).toMatchObject({ step_status: "DONE", run_status: "CANCELLED" });
    const detail = await runDetail(h, a.user.token, runId);
    expect(Object.keys(stepStatuses(detail))).not.toContain("intake.ignored");
    expect(detail.stages[0].status).toBe("CANCELLED");
    expect(detail.finished_at).not.toBeNull();
    const task = await h.call("GET", `/tasks/${taskId}`, { token: a.user.token });
    expect(task.body).toMatchObject({ status: "CANCELLED", reason: "CANCELLED_BY_USER" });
    const noRun = await h.call("POST", `/tasks/${taskId}/cancel`, { token: a.user.token });
    expect(noRun.status).toBe(409);
    expect(noRun.body.error.code).toBe("INVALID_STATE");
  });

  it("cancels at once without running attempts and finishes when a dead worker's lease lapses", async () => {
    const a = await actors(h, "dead");
    const w = a.worker.token;
    const idle = await startTask(h, a.user.token);
    const immediate = await h.call("POST", `/tasks/${idle.taskId}/cancel`, { token: a.user.token });
    expect(immediate.body.status).toBe("CANCELLED");

    const busy = await startTask(h, a.user.token);
    const plan = await claimStep(h, w, "intake.plan");
    expect((await h.call("POST", `/tasks/${busy.taskId}/cancel`, { token: a.user.token })).body.status).toBe("CANCELLING");
    await h.expireLease(plan.attempt_id);
    const detail = await runDetail(h, a.user.token, busy.runId);
    expect(detail.status).toBe("CANCELLED");
    expect(stepOf(detail, "intake.plan")).toMatchObject({ status: "CANCELLED", failed_attempts: 0 });
  });

  it("excludes a worker after NO_ACCESS and reports NO_ELIGIBLE_WORKER when every worker is excluded", async () => {
    const isolated = await createHarness();
    try {
      const user = await isolated.createUser("solo");
      const w1 = await isolated.createWorker(user.userId, "w1");
      const w2 = await isolated.createWorker(user.userId, "w2");
      const { taskId, runId } = await startTask(isolated, user.token);
      const first = await claimStep(isolated, w1.token, "intake.plan");
      const ack = await complete(isolated, w1.token, first.attempt_id, { outcome: "FAILED", failure: { cause: "NO_ACCESS", detail: "denied" } });
      expect(ack.body).toMatchObject({ step_status: "READY", run_status: "RUNNING" });
      expect(await claim(isolated, w1.token)).toBeNull();
      expect((await isolated.call("GET", `/tasks/${taskId}`, { token: user.token })).body.reason).toBeNull();
      const second = await claimStep(isolated, w2.token, "intake.plan");
      await complete(isolated, w2.token, second.attempt_id, { outcome: "FAILED", failure: { cause: "NO_ACCESS", detail: "denied" } });
      const task = await isolated.call("GET", `/tasks/${taskId}`, { token: user.token });
      expect(task.body).toMatchObject({ status: "IN_PROGRESS", reason: "NO_ELIGIBLE_WORKER" });
      const detail = await runDetail(isolated, user.token, runId);
      expect(stepOf(detail, "intake.plan")).toMatchObject({ status: "READY", failed_attempts: 0 });
      const w3 = await isolated.createWorker(user.userId, "w3");
      expect((await isolated.call("GET", `/tasks/${taskId}`, { token: user.token })).body.reason).toBeNull();
      await claimStep(isolated, w3.token, "intake.plan");
    } finally {
      await isolated.close();
    }
  });
});
