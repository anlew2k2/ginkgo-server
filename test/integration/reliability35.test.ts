// API 3.5 reliability (protocol §6, §7, §8, §15): infrastructure budget, server-side plan and replan budgets,
// release with affinity, and the transition guard.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { actors, claim, claimStep, complete, done, runDetail, startTask } from "../helpers/flow.ts";
import { createHarness, type Harness } from "../helpers/harness.ts";

type StepView = { step_id: string; status: string; failed_attempts: number; infra_failures: number };
const stepOf = (detail: { steps?: StepView[]; stages?: Array<{ steps: StepView[] }> }, id: string): StepView | undefined =>
  (detail.steps ?? detail.stages?.flatMap((stage) => stage.steps) ?? []).find((step) => step.step_id === id);

describe("API 3.5 failure budgets", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => {
    await h.close();
  });

  it("keeps infrastructure faults off the agent's budget: lease loss and PROVIDER, then DONE (R-7 AC1)", async () => {
    const a = await actors(h, "infra-ok");
    const { runId } = await startTask(h, a.user.token, "quick");
    const first = await claimStep(h, a.worker.token, "only.synthesis");
    await h.expireLease(first.attempt_id);
    const second = await claimStep(h, a.worker.token, "only.synthesis");
    const failed = await complete(h, a.worker.token, second.attempt_id, { outcome: "FAILED", failure: { cause: "PROVIDER", detail: "502 from provider" } });
    expect(failed.body).toMatchObject({ step_status: "READY", run_status: "RUNNING" });
    const third = await claimStep(h, a.worker.token, "only.synthesis");
    await done(h, a.worker.token, third.attempt_id, { stage_result: "PASS" });
    const detail = await runDetail(h, a.user.token, runId);
    expect(detail.status).toBe("DONE");
    expect(stepOf(detail, "only.synthesis")).toMatchObject({ failed_attempts: 0, infra_failures: 2 });
  });

  it("fails the run with INFRA_ATTEMPTS_EXHAUSTED after infra_attempts infrastructure faults (R-7 AC2)", async () => {
    const a = await actors(h, "infra-out");
    const settings = await h.call("GET", "/settings", { token: a.user.token });
    const saved = await h.call("PUT", "/settings", { token: a.user.token, body: { ...settings.body, infra_attempts: 3 } });
    expect(saved.body).toMatchObject({ version: 2, infra_attempts: 3 });
    // A 3.4 client that omits infra_attempts keeps the stored value.
    const { infra_attempts: _omitted, ...legacy } = saved.body;
    const kept = await h.call("PUT", "/settings", { token: a.user.token, body: legacy });
    expect(kept.body).toMatchObject({ version: 3, infra_attempts: 3 });

    const { taskId, runId } = await startTask(h, a.user.token, "quick");
    expect((await runDetail(h, a.user.token, runId)).limits).toMatchObject({ infra_attempts: 3, step_attempts: 2 });
    for (const cause of ["PROVIDER", "HARNESS"]) {
      const work = await claimStep(h, a.worker.token, "only.synthesis");
      await complete(h, a.worker.token, work.attempt_id, { outcome: "FAILED", failure: { cause, detail: cause } });
    }
    const last = await claimStep(h, a.worker.token, "only.synthesis");
    await h.expireLease(last.attempt_id);
    const detail = await runDetail(h, a.user.token, runId);
    expect(detail).toMatchObject({ status: "FAILED", reason: "INFRA_ATTEMPTS_EXHAUSTED" });
    expect(stepOf(detail, "only.synthesis")).toMatchObject({ status: "FAILED", failed_attempts: 0, infra_failures: 3 });
    expect((await h.call("GET", `/tasks/${taskId}`, { token: a.user.token })).body).toMatchObject({ status: "FAILED", reason: "INFRA_ATTEMPTS_EXHAUSTED" });
  });
});

describe("API 3.5 server-side plan and replan budgets (R-9)", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => {
    await h.close();
  });

  it("rejects a plan with more than max_plan_steps nodes and a replan beyond max_replans", async () => {
    const a = await actors(h, "budgets");
    const settings = await h.call("GET", "/settings", { token: a.user.token });
    await h.call("PUT", "/settings", { token: a.user.token, body: { ...settings.body, max_plan_steps: 2, max_replans: 1 } });
    const { runId } = await startTask(h, a.user.token);
    const plan = await claimStep(h, a.worker.token, "intake.plan");
    const nodes = ["a", "b", "c"].map((id) => ({ id, content: id }));
    const tooMany = await complete(h, a.worker.token, plan.attempt_id, { outcome: "DONE", nodes });
    expect(tooMany.status).toBe(400);
    expect(tooMany.body.error.code).toBe("INVALID_REQUEST");
    // The rejected completion leaves the attempt running; a valid one is accepted.
    await done(h, a.worker.token, plan.attempt_id, { nodes: nodes.slice(0, 2) });
    for (const step of ["intake.check", "intake.a", "intake.b"]) await done(h, a.worker.token, (await claimStep(h, a.worker.token, step)).attempt_id);

    const synthesis = await claimStep(h, a.worker.token, "intake.synthesis");
    await done(h, a.worker.token, synthesis.attempt_id, { nodes: [{ id: "fix-1", content: "fix" }] });
    await done(h, a.worker.token, (await claimStep(h, a.worker.token, "intake.fix-1")).attempt_id);
    const second = await claimStep(h, a.worker.token, "intake.synthesis-1");
    const overBudget = await complete(h, a.worker.token, second.attempt_id, { outcome: "DONE", nodes: [{ id: "fix-2", content: "fix" }] });
    expect(overBudget.status).toBe(409);
    expect(overBudget.body.error.code).toBe("INVALID_STATE");
    await done(h, a.worker.token, second.attempt_id, { stage_result: "PASS" });
    expect((await runDetail(h, a.user.token, runId)).status).toBe("RUNNING");
  });
});

describe("API 3.5 release with affinity (R-6)", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => {
    await h.close();
  });

  it("keeps the run with its worker until the hold lapses, then returns it to the pool", async () => {
    const a = await actors(h, "affinity");
    const other = await h.createWorker(a.user.userId, "affinity-other");
    const { runId } = await startTask(h, a.user.token, "quick");
    const work = await claimStep(h, a.worker.token, "only.synthesis");
    const body = { reason: "every provider is cooling down", keep_hold: true };
    const ack = await h.call("POST", `/attempts/${work.attempt_id}/release`, { token: a.worker.token, body });
    expect(ack.status).toBe(200);
    expect(ack.body).toMatchObject({ status: "CANCELLED", step_status: "READY", run_status: "RUNNING" });
    const replay = await h.call("POST", `/attempts/${work.attempt_id}/release`, { token: a.worker.token, body });
    expect(replay.body).toEqual(ack.body);
    const changed = await h.call("POST", `/attempts/${work.attempt_id}/release`, { token: a.worker.token, body: { reason: body.reason } });
    expect(changed.status).toBe(409);

    let detail = await runDetail(h, a.user.token, runId);
    expect(detail.worker).toEqual({ name: "affinity-worker" });
    expect(detail.attempts[0]).toMatchObject({ status: "CANCELLED", released_by: "worker" });
    expect(stepOf(detail, "only.synthesis")).toMatchObject({ failed_attempts: 0, infra_failures: 0 });
    expect(await claim(h, other.token)).toBeNull();
    const events = await h.db.sql`select count(*)::int as n from events where run_id = ${runId} and kind = 'RUN_RELEASED'`;
    expect(events[0]?.["n"]).toBe(0);

    const back = await claimStep(h, a.worker.token, "only.synthesis");
    await h.call("POST", `/attempts/${back.attempt_id}/release`, { token: a.worker.token, body });
    await h.db.sql`update runs set hold_expires_at = clock_timestamp() - interval '1 second' where run_id = ${runId}`;
    const taken = await claimStep(h, other.token, "only.synthesis");
    expect(taken.run.run_id).toBe(runId);
    detail = await runDetail(h, a.user.token, runId);
    expect(detail.worker).toEqual({ name: "affinity-other" });
    const released = await h.db.sql`select payload->>'by' as by from events where run_id = ${runId} and kind = 'RUN_RELEASED'`;
    expect(released.map((row) => row["by"])).toEqual(["lease"]);
  });

  it("still returns the run to the pool on a 3.4 release body", async () => {
    const a = await actors(h, "plain-release");
    const other = await h.createWorker(a.user.userId, "plain-other");
    const { runId } = await startTask(h, a.user.token, "quick");
    const work = await claimStep(h, a.worker.token, "only.synthesis");
    const plain = await h.call("POST", `/attempts/${work.attempt_id}/release`, { token: a.worker.token, body: { reason: "no provider" } });
    // keep_hold: false hashes like the 3.4 body, so either form replays the stored reply.
    const explicit = await h.call("POST", `/attempts/${work.attempt_id}/release`, { token: a.worker.token, body: { reason: "no provider", keep_hold: false } });
    expect(explicit.body).toEqual(plain.body);
    expect((await runDetail(h, a.user.token, runId)).worker).toBeNull();
    expect((await claimStep(h, other.token, "only.synthesis")).run.run_id).toBe(runId);
  });
});

describe("transition guard (R-10)", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => {
    await h.close();
  });

  it("rejects illegal status changes in the database", async () => {
    const a = await actors(h, "guard");
    const { runId } = await startTask(h, a.user.token, "quick");
    const work = await claimStep(h, a.worker.token, "only.synthesis");
    await h.expireLease(work.attempt_id);
    const again = await claimStep(h, a.worker.token, "only.synthesis");
    await expect(h.db.sql`update attempts set status = 'DONE', finished_at = clock_timestamp() where attempt_id = ${work.attempt_id}`).rejects.toThrow(
      /illegal attempts status transition LEASE_LOST -> DONE/,
    );
    await done(h, a.worker.token, again.attempt_id, { stage_result: "PASS" });
    await expect(h.db.sql`update runs set status = 'RUNNING', finished_at = null where run_id = ${runId}`).rejects.toThrow(
      /illegal runs status transition DONE -> RUNNING/,
    );
    await expect(h.db.sql`update steps set status = 'READY' where run_id = ${runId}`).rejects.toThrow(/illegal steps status transition DONE -> READY/);
    await expect(h.db.sql`update stages set status = 'FAILED' where run_id = ${runId}`).rejects.toThrow(/illegal stages status transition PASS -> FAILED/);
    expect((await runDetail(h, a.user.token, runId)).status).toBe("DONE");
  });
});
