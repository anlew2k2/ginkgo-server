import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { actors, claim, claimStep, complete, done, runDetail, startTask, stepOf } from "../helpers/flow.ts";
import { createHarness, type Harness } from "../helpers/harness.ts";

describe("protocol rules", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => {
    await h.close();
  });

  it("requeues a CANCELLED attempt of a running run without counting it", async () => {
    const a = await actors(h, "requeue");
    const { runId } = await startTask(h, a.user.token, "quick");
    const work = await claimStep(h, a.worker.token, "only.synthesis");
    const ack = await complete(h, a.worker.token, work.attempt_id, { outcome: "CANCELLED" });
    expect(ack.body).toMatchObject({ status: "CANCELLED", step_status: "READY", run_status: "RUNNING" });
    expect(stepOf(await runDetail(h, a.user.token, runId), "only.synthesis").failed_attempts).toBe(0);
  });

  it("closes open questions on cancel and refuses later answers", async () => {
    const a = await actors(h, "closer");
    const { taskId, runId } = await startTask(h, a.user.token, "quick");
    const work = await claimStep(h, a.worker.token, "only.synthesis");
    await complete(h, a.worker.token, work.attempt_id, { outcome: "NEEDS_HUMAN", result_md: "?" });
    const cancelled = await h.call("POST", `/tasks/${taskId}/cancel`, { token: a.user.token });
    expect(cancelled.body.status).toBe("CANCELLED");
    const task = await h.call("GET", `/tasks/${taskId}`, { token: a.user.token });
    expect(task.body).toMatchObject({ status: "CANCELLED", open_questions: [] });
    const answer = await h.call("POST", `/tasks/${taskId}/answers`, {
      token: a.user.token,
      body: { answers: [{ question: 1, text: "late" }] },
      headers: { "idempotency-key": "late" },
    });
    expect(answer.body.results[0]).toMatchObject({ question: 1, status: 409 });
    const events = await h.db.sql`select kind from events where run_id = ${runId} order by event_id`;
    expect(events.map((row) => row["kind"])).toEqual(["QUESTION_OPENED", "RUN_RELEASED", "RUN_CANCELLED"]);
  });

  it("numbers questions per task across runs", async () => {
    const a = await actors(h, "numbers");
    const { taskId } = await startTask(h, a.user.token, "quick");
    const first = await claimStep(h, a.worker.token, "only.synthesis");
    await complete(h, a.worker.token, first.attempt_id, { outcome: "NEEDS_HUMAN", result_md: "one" });
    await h.call("POST", `/tasks/${taskId}/cancel`, { token: a.user.token });
    await h.call("POST", `/tasks/${taskId}/start`, { token: a.user.token });
    const second = await claimStep(h, a.worker.token, "only.synthesis");
    const ack = await complete(h, a.worker.token, second.attempt_id, { outcome: "NEEDS_HUMAN", result_md: "two" });
    expect(ack.body.question_number).toBe(2);
    expect(await claim(h, a.worker.token)).toBeNull();
  });

  it("records status transitions with their cause through triggers", async () => {
    const a = await actors(h, "history");
    const { runId } = await startTask(h, a.user.token, "quick");
    const work = await claimStep(h, a.worker.token, "only.synthesis");
    await done(h, a.worker.token, work.attempt_id, { stage_result: "PASS" });
    const rows = await h.db.sql`select entity_kind, entity_id, from_status, to_status, cause from transitions
      where run_id = ${runId} order by transition_id`;
    const summary = rows.map((row) => `${String(row["entity_kind"])}:${String(row["from_status"])}->${String(row["to_status"])}@${String(row["cause"])}`);
    expect(summary).toEqual([
      "run:null->RUNNING@start",
      "stage:null->RUNNING@start",
      "step:null->PENDING@start",
      "step:PENDING->READY@start",
      "step:READY->RUNNING@claim",
      "attempt:null->RUNNING@claim",
      "attempt:RUNNING->DONE@complete",
      "step:RUNNING->DONE@complete",
      "stage:RUNNING->PASS@complete",
      "run:RUNNING->DONE@complete",
    ]);
  });
});
