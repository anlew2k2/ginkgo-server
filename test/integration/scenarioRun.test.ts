import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { actors, claim, claimStep, complete, done, runDetail, runEvents, startTask, stepStatuses, type Actors } from "../helpers/flow.ts";
import { createHarness, type Harness } from "../helpers/harness.ts";

describe("full run: plan, nodes, synthesis, next stage, DONE", () => {
  let h: Harness;
  let a: Actors;
  beforeAll(async () => {
    h = await createHarness();
    a = await actors(h);
  });
  afterAll(async () => {
    await h.close();
  });

  it("runs every stage to DONE", async () => {
    const { taskId, runId } = await startTask(h, a.user.token);
    let detail = await runDetail(h, a.user.token, runId);
    expect(stepStatuses(detail)).toEqual({ "intake.plan": "READY", "intake.check": "PENDING", "intake.synthesis": "PENDING" });

    const plan = await claimStep(h, a.worker.token, "intake.plan");
    expect(plan.inputs.map((input: { ref: string }) => input.ref)).toEqual(["task", "transcript", "attempts"]);
    expect(plan.limits).toEqual({ max_plan_steps: 50, replans_left: 20, step_timeout_minutes: 90 });
    await done(h, a.worker.token, plan.attempt_id, {
      nodes: [
        { id: "a", content: "do a" },
        { id: "b", content: "do b", depends_on: ["a", "check"] },
      ],
    });
    detail = await runDetail(h, a.user.token, runId);
    expect(stepStatuses(detail)).toEqual({
      "intake.plan": "DONE",
      "intake.check": "READY",
      "intake.synthesis": "PENDING",
      "intake.a": "READY",
      "intake.b": "PENDING",
    });

    const check = await claimStep(h, a.worker.token, "intake.check");
    expect(check.inputs.map((input: { ref: string }) => input.ref)).toEqual(["task", "transcript", "plan", "deps/intake.plan", "attempts"]);
    const planInput = await h.call("GET", `/attempts/${check.attempt_id}/inputs?ref=plan`, { token: a.worker.token });
    expect(planInput.text).toBe(`result of ${plan.attempt_id}`);
    await done(h, a.worker.token, check.attempt_id);
    const nodeA = await claimStep(h, a.worker.token, "intake.a");
    expect(nodeA.step.content).toBe("do a");
    expect(nodeA.step.source).toBe("PLAN");
    expect(nodeA.step.instruction_step_id).toBeNull();
    await done(h, a.worker.token, nodeA.attempt_id);
    const nodeB = await claimStep(h, a.worker.token, "intake.b");
    expect(nodeB.step.depends_on).toEqual(["intake.a", "intake.check"]);
    await done(h, a.worker.token, nodeB.attempt_id);

    const synthesis = await claimStep(h, a.worker.token, "intake.synthesis");
    expect(synthesis.step.actions).toEqual(["review"]);
    expect(synthesis.inputs.map((input: { ref: string }) => input.ref)).toEqual([
      "task",
      "transcript",
      "plan",
      "deps/intake.plan",
      "deps/intake.check",
      "deps/intake.a",
      "deps/intake.b",
      "attempts",
    ]);
    await done(h, a.worker.token, synthesis.attempt_id, { stage_result: "PASS", result_md: "intake summary" });

    const buildPlan = await claimStep(h, a.worker.token, "build.plan");
    expect(buildPlan.step.stage_index).toBe(1);
    expect(buildPlan.step.stage_count).toBe(3);
    expect(buildPlan.inputs.map((input: { ref: string }) => input.ref)).toEqual(["task", "transcript", "stages/intake", "attempts"]);
    const stageInput = await h.call("GET", `/attempts/${buildPlan.attempt_id}/inputs?ref=stages/intake`, { token: a.worker.token });
    expect(stageInput.text).toBe("intake summary");
    await done(h, a.worker.token, buildPlan.attempt_id, { nodes: [] });
    const buildSynthesis = await claimStep(h, a.worker.token, "build.synthesis");
    await done(h, a.worker.token, buildSynthesis.attempt_id, { outcome: "NO_OP" });
    const deliver = await claimStep(h, a.worker.token, "deliver.synthesis");
    const ack = await done(h, a.worker.token, deliver.attempt_id, { stage_result: "PASS", result_md: "final result" });
    expect(ack).toMatchObject({ status: "DONE", step_status: "DONE", run_status: "DONE", question_number: null });

    expect(await claim(h, a.worker.token)).toBeNull();
    detail = await runDetail(h, a.user.token, runId);
    expect(detail.status).toBe("DONE");
    expect(detail.worker).toEqual({ name: "alice-worker" });
    expect(detail.finished_early_at_stage).toBeNull();
    expect(detail.stages.map((stage: { status: string }) => stage.status)).toEqual(["PASS", "NO_OP", "PASS"]);
    const task = await h.call("GET", `/tasks/${taskId}`, { token: a.user.token });
    expect(task.body).toMatchObject({ status: "DONE", reason: null, latest_run_id: runId, open_questions: [] });
    const result = await h.call("GET", `/runs/${runId}/result`, { token: a.user.token });
    expect(result.body).toEqual({ run_id: runId, status: "DONE", result_md: "final result" });
    const again = await h.call("POST", `/tasks/${taskId}/start`, { token: a.user.token });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe("INVALID_STATE");
  });

  it("ends the run early when a synthesis sends finish_run, and rejects finish_run elsewhere", async () => {
    const { taskId, runId } = await startTask(h, a.user.token);
    const plan = await claimStep(h, a.worker.token, "intake.plan");
    const onPlan = await complete(h, a.worker.token, plan.attempt_id, { outcome: "DONE", nodes: [], finish_run: true });
    expect(onPlan.status).toBe(400);
    await done(h, a.worker.token, plan.attempt_id, { nodes: [] });
    const check = await claimStep(h, a.worker.token, "intake.check");
    expect((await complete(h, a.worker.token, check.attempt_id, { outcome: "DONE", finish_run: true })).status).toBe(400);
    await done(h, a.worker.token, check.attempt_id);
    const synthesis = await claimStep(h, a.worker.token, "intake.synthesis");
    const withoutResult = await complete(h, a.worker.token, synthesis.attempt_id, { outcome: "DONE", nodes: [{ id: "x", content: "x" }], finish_run: true });
    expect(withoutResult.status).toBe(400);
    const notBoolean = await complete(h, a.worker.token, synthesis.attempt_id, { outcome: "DONE", stage_result: "PASS", finish_run: "yes" });
    expect(notBoolean.status).toBe(400);
    const ack = await done(h, a.worker.token, synthesis.attempt_id, { stage_result: "PASS", result_md: "Not needed: already done.", finish_run: true });
    expect(ack).toMatchObject({ status: "DONE", step_status: "DONE", run_status: "DONE" });

    const detail = await runDetail(h, a.user.token, runId);
    expect(detail).toMatchObject({ status: "DONE", reason: null, finished_early_at_stage: "intake" });
    expect(detail.stages.map((stage: { stage_id: string; status: string }) => `${stage.stage_id}:${stage.status}`)).toEqual(["intake:PASS"]);
    expect(await claim(h, a.worker.token)).toBeNull();
    const result = await h.call("GET", `/runs/${runId}/result`, { token: a.user.token });
    expect(result.body).toEqual({ run_id: runId, status: "DONE", result_md: "Not needed: already done." });
    expect((await h.call("GET", `/tasks/${taskId}`, { token: a.user.token })).body).toMatchObject({ status: "DONE", reason: null });
    const runDone = (await runEvents(h, runId)).filter((event) => event.kind === "RUN_DONE");
    expect(runDone).toEqual([{ kind: "RUN_DONE", payload: { finished_early_at_stage: "intake", summary: expect.stringContaining("finished early") } }]);
  });

  it("treats finish_run on the last stage as a normal finish", async () => {
    const { runId } = await startTask(h, a.user.token, "quick");
    const only = await claimStep(h, a.worker.token, "only.synthesis");
    const ack = await done(h, a.worker.token, only.attempt_id, { stage_result: "NO_OP", result_md: "last", finish_run: true });
    expect(ack.run_status).toBe("DONE");
    expect((await runDetail(h, a.user.token, runId)).finished_early_at_stage).toBeNull();
    const runDone = (await runEvents(h, runId)).filter((event) => event.kind === "RUN_DONE");
    expect(runDone).toEqual([{ kind: "RUN_DONE", payload: { summary: expect.any(String) } }]);
  });
});
