// API 3.0 claim rules and releases: one worker holds a run (NG1), a run runs one step at a time (NG3), and a run goes
// back to the pool only through a release (NG4).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { actors, claim, claimStep, complete, createTask, done, releaseAttempt, releaseRun, runDetail, runEvents, startTask, stepOf } from "../helpers/flow.ts";
import { createHarness, type CallResult, type Harness } from "../helpers/harness.ts";

describe("run holding and releases", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => {
    await h.close();
  });

  it("prefers runs it holds, sets no attempt limit, and frees a run that waits for an answer", async () => {
    const a = await actors(h, "holder");
    const w = a.worker.token;
    const other = await h.createWorker(a.user.userId, "holder-other");
    const first = await startTask(h, a.user.token);
    const plan = await claimStep(h, w, "intake.plan");
    await done(h, w, plan.attempt_id, { nodes: [{ id: "x", content: "x" }] });
    expect((await runDetail(h, a.user.token, first.runId)).worker).toEqual({ name: "holder-worker" });

    // A high-priority unheld run comes after the runs the worker holds (NG8).
    const urgentTask = await createTask(h, a.user.token, "quick", { priority: "high" });
    const urgent = await h.call("POST", `/tasks/${urgentTask}/start`, { token: a.user.token });
    const check = await claimStep(h, w, "intake.check");
    expect(check.run.run_id).toBe(first.runId);
    const urgentWork = await claimStep(h, w, "only.synthesis");
    expect(urgentWork.run.run_id).toBe(urgent.body.run_id);
    // NG8: no server limit; the worker takes a third run while it runs two attempts.
    const third = await startTask(h, a.user.token, "quick");
    const thirdWork = await claimStep(h, w, "only.synthesis");
    expect(thirdWork.run.run_id).toBe(third.runId);
    const runs = await h.call("GET", `/tasks/${urgentTask}/runs`, { token: a.user.token });
    expect(runs.body.runs[0].worker).toEqual({ name: "holder-worker" });

    await complete(h, w, check.attempt_id, { outcome: "NEEDS_HUMAN", result_md: "Which one?" });
    await done(h, w, urgentWork.attempt_id, { stage_result: "PASS" });
    const x = await claimStep(h, w, "intake.x");
    expect(x.run.run_id).toBe(first.runId);
    expect((await done(h, w, x.attempt_id)).run_status).toBe("WAITING_FOR_HITL");
    // NG9: a run that waits for an answer goes back to the pool at once.
    expect((await runDetail(h, a.user.token, first.runId)).worker).toBeNull();
    expect((await runEvents(h, first.runId)).filter((event) => event.kind === "RUN_RELEASED")).toEqual([
      { kind: "RUN_RELEASED", payload: { by: "hitl", worker_name: "holder-worker" } },
    ]);
    expect(await claim(h, w)).toBeNull();

    const answered = await h.call("POST", `/tasks/${first.taskId}/answers`, {
      token: a.user.token,
      body: { answers: [{ question: 1, text: "That one" }] },
      headers: { "idempotency-key": "holder-1" },
    });
    expect(answered.body.results[0].status).toBe(200);
    const retry = await claimStep(h, other.token, "intake.check");
    expect(retry.run.run_id).toBe(first.runId);
    expect((await runDetail(h, a.user.token, first.runId)).worker).toEqual({ name: "holder-other" });
  });

  it("renews the hold on claim, heartbeat and complete, and frees an idle run once the hold expires", async () => {
    const a = await actors(h, "hold");
    const w = a.worker.token;
    const other = await h.createWorker(a.user.userId, "hold-other");
    const { runId } = await startTask(h, a.user.token, "quick");
    const hold = async (): Promise<number> => {
      const rows = await h.db.sql`select extract(epoch from hold_expires_at - clock_timestamp())::int as seconds from runs where run_id = ${runId}`;
      return Number(rows[0]?.["seconds"]);
    };
    const pastHold = async (): Promise<void> => {
      await h.db.sql`update runs set hold_expires_at = clock_timestamp() - interval '1 second' where run_id = ${runId}`;
    };
    const work = await claimStep(h, w, "only.synthesis");
    expect(await hold()).toBeGreaterThan(3500);
    await pastHold();
    // A running attempt keeps the run held, and its heartbeat renews the hold.
    expect(await claim(h, other.token)).toBeNull();
    expect((await runDetail(h, a.user.token, runId)).worker).toEqual({ name: "hold-worker" });
    expect((await h.call("POST", `/attempts/${work.attempt_id}/heartbeat`, { token: w })).status).toBe(200);
    expect(await hold()).toBeGreaterThan(3500);
    await pastHold();
    await complete(h, w, work.attempt_id, { outcome: "FAILED", failure: { cause: "TIMEOUT", detail: "slow" } });
    expect(await hold()).toBeGreaterThan(3500);

    await pastHold();
    expect((await runDetail(h, a.user.token, runId)).worker).toBeNull();
    expect(await runEvents(h, runId)).toEqual([{ kind: "RUN_RELEASED", payload: { by: "lease", worker_name: "hold-worker" } }]);
    const taken = await claimStep(h, other.token, "only.synthesis");
    expect(taken.run.run_id).toBe(runId);
  });

  it("runs one step of a run at a time, the lowest ordinal first", async () => {
    const a = await actors(h, "serial");
    const other = await h.createWorker(a.user.userId, "serial-other");
    const { runId } = await startTask(h, a.user.token);
    const plan = await claimStep(h, a.worker.token, "intake.plan");
    await done(h, a.worker.token, plan.attempt_id, {
      nodes: [
        { id: "b", content: "b" },
        { id: "a", content: "a" },
      ],
    });
    const check = await claimStep(h, a.worker.token, "intake.check");
    expect(await claim(h, a.worker.token)).toBeNull();
    expect(await claim(h, other.token)).toBeNull();
    const detail = await runDetail(h, a.user.token, runId);
    expect(detail.attempts.filter((attempt: { status: string }) => attempt.status === "RUNNING")).toHaveLength(1);
    await expect(
      h.db.sql`insert into attempts (run_id, step_id, worker_id, worker_name, worker_version, status, lease_expires_at)
        values (${runId}, 'intake.b', ${other.workerId}, 'serial-other', 'x', 'RUNNING', clock_timestamp() + interval '1 minute')`,
    ).rejects.toThrow(/attempts_one_running_per_run/);
    await done(h, a.worker.token, check.attempt_id);
    await claimStep(h, a.worker.token, "intake.b");
  });

  it("keeps the run with its worker when the lease lapses", async () => {
    const a = await actors(h, "lapse");
    const other = await h.createWorker(a.user.userId, "lapse-other");
    const { runId } = await startTask(h, a.user.token, "quick");
    const work = await claimStep(h, a.worker.token, "only.synthesis");
    await h.expireLease(work.attempt_id);
    expect(await claim(h, other.token)).toBeNull();
    const detail = await runDetail(h, a.user.token, runId);
    expect(detail).toMatchObject({ status: "RUNNING", worker: { name: "lapse-worker" } });
    // API 3.5: a lapsed lease is an infrastructure fault, not an agent fault.
    expect(stepOf(detail, "only.synthesis")).toMatchObject({ status: "READY", failed_attempts: 0, infra_failures: 1 });
    expect(detail.attempts[0].status).toBe("LEASE_LOST");
    const again = await claimStep(h, a.worker.token, "only.synthesis");
    expect(again.run.run_id).toBe(runId);
  });

  it("lets a worker release its run: CANCELLED, not counted, claimable by another worker", async () => {
    const a = await actors(h, "giver");
    const intruder = await h.createWorker(a.user.userId, "giver-intruder");
    const taker = await h.createWorker(a.user.userId, "giver-taker");
    const { runId } = await startTask(h, a.user.token, "quick");
    const work = await claimStep(h, a.worker.token, "only.synthesis");

    expect((await h.call("POST", `/attempts/${work.attempt_id}/release`, { token: a.worker.token, body: {} })).status).toBe(400);
    expect((await releaseAttempt(h, a.worker.token, work.attempt_id, "")).status).toBe(400);
    expect((await releaseAttempt(h, intruder.token, work.attempt_id)).status).toBe(404);
    expect((await releaseAttempt(h, a.worker.token, "00000000-0000-4000-8000-000000000000")).status).toBe(404);

    const released = await releaseAttempt(h, a.worker.token, work.attempt_id, "claude and codex are out of quota");
    expect(released.status).toBe(200);
    expect(released.body).toEqual({ attempt_id: work.attempt_id, status: "CANCELLED", step_status: "READY", run_status: "RUNNING", question_number: null });
    const replay = await releaseAttempt(h, a.worker.token, work.attempt_id, "claude and codex are out of quota");
    expect(replay.body).toEqual(released.body);
    const otherReason = await releaseAttempt(h, a.worker.token, work.attempt_id, "something else");
    expect(otherReason.body.error.code).toBe("ATTEMPT_CLOSED");
    const beat = await h.call("POST", `/attempts/${work.attempt_id}/heartbeat`, { token: a.worker.token });
    expect(beat.body.error.code).toBe("LEASE_LOST");
    expect((await complete(h, a.worker.token, work.attempt_id, { outcome: "DONE", stage_result: "PASS" })).body.error.code).toBe("ATTEMPT_CLOSED");

    const detail = await runDetail(h, a.user.token, runId);
    expect(detail).toMatchObject({ status: "RUNNING", worker: null });
    expect(stepOf(detail, "only.synthesis")).toMatchObject({ status: "READY", failed_attempts: 0 });
    expect(detail.attempts[0]).toMatchObject({ status: "CANCELLED", failure: null });
    expect(await runEvents(h, runId)).toEqual([
      { kind: "RUN_RELEASED", payload: { by: "worker", worker_name: "giver-worker", reason: "claude and codex are out of quota" } },
    ]);

    const taken = await claimStep(h, taker.token, "only.synthesis");
    expect(taken.run.run_id).toBe(runId);
    expect((await runDetail(h, a.user.token, runId)).worker).toEqual({ name: "giver-taker" });
    const attempts = await h.call("GET", `/attempts/${taken.attempt_id}/inputs?ref=attempts`, { token: taker.token });
    expect(attempts.text).toBe("# Earlier attempts\n\n- Attempt 1 — CANCELLED (released by worker): claude and codex are out of quota\n");
  });

  it("lets the user release a run whose worker is gone, and refuses finished runs", async () => {
    const a = await actors(h, "rescuer");
    const taker = await h.createWorker(a.user.userId, "rescuer-taker");
    const { taskId, runId } = await startTask(h, a.user.token, "quick");
    const work = await claimStep(h, a.worker.token, "only.synthesis");

    expect((await releaseRun(h, a.user.token, runId, { reason: "" })).status).toBe(400);
    expect((await releaseRun(h, a.user.token, runId, { reason: "x", extra: 1 })).status).toBe(400);
    const released = await releaseRun(h, a.user.token, runId, { reason: "laptop is off" });
    expect(released.status).toBe(200);
    expect(released.body).toMatchObject({ run_id: runId, status: "RUNNING", worker: null });
    expect((await h.call("POST", `/attempts/${work.attempt_id}/heartbeat`, { token: a.worker.token })).body.error.code).toBe("LEASE_LOST");
    expect((await complete(h, a.worker.token, work.attempt_id, { outcome: "DONE", stage_result: "PASS" })).body.error.code).toBe("LEASE_LOST");
    let detail = await runDetail(h, a.user.token, runId);
    expect(stepOf(detail, "only.synthesis")).toMatchObject({ status: "READY", failed_attempts: 0 });
    expect(detail.attempts[0]).toMatchObject({ status: "CANCELLED", failure: null });

    const taken = await claimStep(h, taker.token, "only.synthesis");
    const earlier = await h.call("GET", `/attempts/${taken.attempt_id}/inputs?ref=attempts`, { token: taker.token });
    expect(earlier.text).toBe("# Earlier attempts\n\n- Attempt 1 — CANCELLED (released by user): laptop is off\n");
    const again = await releaseRun(h, a.user.token, runId);
    expect(again.body.worker).toBeNull();
    const noop = await releaseRun(h, a.user.token, runId);
    expect(noop.status).toBe(200);
    expect(await runEvents(h, runId)).toEqual([
      { kind: "RUN_RELEASED", payload: { by: "user", reason: "laptop is off" } },
      { kind: "RUN_RELEASED", payload: { by: "user" } },
    ]);
    expect((await h.call("POST", `/attempts/${taken.attempt_id}/heartbeat`, { token: taker.token })).status).toBe(409);

    const work2 = await claimStep(h, a.worker.token, "only.synthesis");
    expect((await h.call("POST", `/tasks/${taskId}/cancel`, { token: a.user.token })).body.status).toBe("CANCELLING");
    const whileCancelling = await releaseRun(h, a.user.token, runId);
    expect(whileCancelling.body).toMatchObject({ status: "CANCELLED", worker: null });
    detail = await runDetail(h, a.user.token, runId);
    expect(stepOf(detail, "only.synthesis").status).toBe("CANCELLED");
    expect(detail.attempts.find((attempt: { attempt_id: string }) => attempt.attempt_id === work2.attempt_id).status).toBe("CANCELLED");
    const finished = await releaseRun(h, a.user.token, runId);
    expect(finished.status).toBe(409);
    expect(finished.body.error.code).toBe("INVALID_STATE");
    expect((await releaseRun(h, a.user.token, "00000000-0000-4000-8000-000000000000")).status).toBe(404);
  });

  it("answers run statuses only for runs this worker worked on (NG10)", async () => {
    const a = await actors(h, "cleaner");
    const second = await h.createWorker(a.user.userId, "cleaner-second");
    const finished = await startTask(h, a.user.token, "quick");
    const work = await claimStep(h, a.worker.token, "only.synthesis");
    await done(h, a.worker.token, work.attempt_id, { stage_result: "PASS" });
    const waiting = await startTask(h, a.user.token, "quick");
    const unknown = "00000000-0000-4000-8000-000000000000";
    const statuses = async (token: string, runIds: unknown): Promise<CallResult> => h.call("POST", "/run-statuses", { token, body: { run_ids: runIds } });

    const mine = await statuses(a.worker.token, [finished.runId, waiting.runId, unknown, finished.runId]);
    expect(mine.status).toBe(200);
    expect(mine.body).toEqual({ runs: [{ run_id: finished.runId, status: "DONE", finished_at: expect.any(String) }] });
    expect((await statuses(second.token, [finished.runId, waiting.runId])).body).toEqual({ runs: [] });
    await claimStep(h, second.token, "only.synthesis");
    expect((await statuses(second.token, [finished.runId, waiting.runId])).body).toEqual({
      runs: [{ run_id: waiting.runId, status: "RUNNING", finished_at: null }],
    });

    expect((await statuses(a.worker.token, [])).status).toBe(400);
    expect(
      (
        await statuses(
          a.worker.token,
          Array.from({ length: 201 }, () => unknown),
        )
      ).status,
    ).toBe(400);
    expect((await statuses(a.worker.token, ["not-a-uuid"])).status).toBe(400);
    expect((await h.call("POST", "/run-statuses", { token: a.user.token, body: { run_ids: [unknown] } })).status).toBe(401);
  });
});
