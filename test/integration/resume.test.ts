// API 3.5 resume (protocol §15, R-8): a new run that carries the closed stages of a FAILED or CANCELLED run, pinned to
// its workflow version, plus the transcript wording for questions closed without an answer (R-12).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { actors, claimStep, complete, createTask, done, runDetail, type Actors } from "../helpers/flow.ts";
import { createHarness, type Harness } from "../helpers/harness.ts";
import { callTool } from "../helpers/mcp.ts";

const INTAKE_RESULT = "# Intake\n\nScope agreed: build the widget.";

/** Runs the `simple` workflow through intake (PASS) and fails build.plan with BLOCKED. */
async function failAtBuild(h: Harness, a: Actors, taskId: string): Promise<string> {
  const started = await h.call("POST", `/tasks/${taskId}/start`, { token: a.user.token });
  expect(started.status).toBe(201);
  const w = a.worker.token;
  await done(h, w, (await claimStep(h, w, "intake.plan")).attempt_id, { nodes: [] });
  await done(h, w, (await claimStep(h, w, "intake.check")).attempt_id);
  await done(h, w, (await claimStep(h, w, "intake.synthesis")).attempt_id, { stage_result: "PASS", result_md: INTAKE_RESULT });
  const build = await claimStep(h, w, "build.plan");
  await complete(h, w, build.attempt_id, { outcome: "FAILED", failure: { cause: "BLOCKED", detail: "needs a decision" }, result_md: "# Blocked" });
  return started.body.run_id as string;
}

describe("resume a run (API 3.5)", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => {
    await h.close();
  });

  it("carries closed stages and continues at the first stage that did not close", async () => {
    const a = await actors(h, "resume");
    const taskId = await createTask(h, a.user.token);
    const failedRunId = await failAtBuild(h, a, taskId);
    const failed = await runDetail(h, a.user.token, failedRunId);
    expect(failed).toMatchObject({ status: "FAILED", reason: "STEP_BLOCKED" });

    // A priority edit does not change what the task asks for, so it does not block a resume.
    expect((await h.call("PATCH", `/tasks/${taskId}`, { token: a.user.token, body: { priority: "high" } })).status).toBe(200);
    const resumed = await h.call("POST", `/runs/${failedRunId}/resume`, { token: a.user.token });
    expect(resumed.status).toBe(201);
    expect(resumed.body).toMatchObject({
      task_id: taskId,
      status: "RUNNING",
      resumed_from_run_id: failedRunId,
      workflow_version: failed.workflow_version,
      workflow_hash: failed.workflow_hash,
    });
    const newRunId = resumed.body.run_id as string;
    const detail = await runDetail(h, a.user.token, newRunId);
    expect(detail.stages.map((stage: { stage_id: string; status: string }) => [stage.stage_id, stage.status])).toEqual([
      ["intake", "PASS"],
      ["build", "RUNNING"],
    ]);
    const carried = await h.db.sql`select result_md from stages where run_id = ${newRunId} and stage_id = 'intake'`;
    expect(carried[0]?.["result_md"]).toBe(INTAKE_RESULT);

    const first = await claimStep(h, a.worker.token, "build.plan");
    expect(first.run).toMatchObject({ run_id: newRunId, resumed_from_run_id: failedRunId });
    expect(first.inputs.map((input: { ref: string }) => input.ref)).toContain("stages/intake");
    const stageInput = await h.call("GET", `/attempts/${first.attempt_id}/inputs?ref=stages/intake`, { token: a.worker.token });
    expect(stageInput.text).toBe(INTAKE_RESULT);
    await done(h, a.worker.token, first.attempt_id, { nodes: [] });
    await done(h, a.worker.token, (await claimStep(h, a.worker.token, "build.synthesis")).attempt_id, { stage_result: "PASS" });
    await done(h, a.worker.token, (await claimStep(h, a.worker.token, "deliver.synthesis")).attempt_id, { stage_result: "PASS" });
    expect((await runDetail(h, a.user.token, newRunId)).status).toBe("DONE");
    expect((await h.call("GET", `/tasks/${taskId}`, { token: a.user.token })).body.status).toBe("DONE");
  });

  it("restarts an earlier closed stage with from_stage and refuses a later or unknown one", async () => {
    const a = await actors(h, "from-stage");
    const taskId = await createTask(h, a.user.token);
    const runId = await failAtBuild(h, a, taskId);
    for (const fromStage of ["deliver", "nope"]) {
      const refused = await h.call("POST", `/runs/${runId}/resume`, { token: a.user.token, body: { from_stage: fromStage } });
      expect({ fromStage, status: refused.status }).toEqual({ fromStage, status: 400 });
    }
    const resumed = await h.call("POST", `/runs/${runId}/resume`, { token: a.user.token, body: { from_stage: "intake" } });
    expect(resumed.status).toBe(201);
    const detail = await runDetail(h, a.user.token, resumed.body.run_id);
    expect(detail.stages.map((stage: { stage_id: string }) => stage.stage_id)).toEqual(["intake"]);
    await claimStep(h, a.worker.token, "intake.plan");
  });

  it("refuses runs that are not resumable", async () => {
    const a = await actors(h, "refusals");
    const taskId = await createTask(h, a.user.token);
    const runId = await failAtBuild(h, a, taskId);
    const bob = await actors(h, "refusals-bob");
    expect((await h.call("POST", `/runs/${runId}/resume`, { token: bob.user.token })).status).toBe(404);

    const resumed = await h.call("POST", `/runs/${runId}/resume`, { token: a.user.token });
    const active = await h.call("POST", `/runs/${resumed.body.run_id}/resume`, { token: a.user.token });
    expect(active.status).toBe(409);
    const older = await h.call("POST", `/runs/${runId}/resume`, { token: a.user.token });
    expect(older.status).toBe(409);
    expect(older.body.error.code).toBe("INVALID_STATE");

    // A task changed after its run started needs a new start: stage results and approvals were for the old content.
    const c = await actors(h, "refusals-changed");
    const changedTask = await createTask(h, c.user.token);
    const changedRun = await failAtBuild(h, c, changedTask);
    const update = await h.call("PATCH", `/tasks/${changedTask}`, { token: c.user.token, body: { content: "# Build another thing" } });
    expect(update.status).toBe(200);
    const stale = await h.call("POST", `/runs/${changedRun}/resume`, { token: c.user.token });
    expect(stale.status).toBe(409);
  });

  it("resumes a cancelled run over MCP and tells the agent a question was closed without an answer", async () => {
    const a = await actors(h, "cancelled");
    const taskId = await createTask(h, a.user.token);
    const started = await h.call("POST", `/tasks/${taskId}/start`, { token: a.user.token });
    const runId = started.body.run_id as string;
    const plan = await claimStep(h, a.worker.token, "intake.plan");
    await complete(h, a.worker.token, plan.attempt_id, { outcome: "NEEDS_HUMAN", result_md: "Which database?" });
    expect((await h.call("POST", `/tasks/${taskId}/cancel`, { token: a.user.token })).status).toBe(200);
    expect((await runDetail(h, a.user.token, runId)).status).toBe("CANCELLED");

    const result = await callTool(h, a.user.token, "resume_run", { run_id: runId });
    expect(result.isError).toBeFalsy();
    expect(result.body).toMatchObject({ resumed_from_run_id: runId, status: "RUNNING" });
    const again = await claimStep(h, a.worker.token, "intake.plan");
    const transcript = await h.call("GET", `/attempts/${again.attempt_id}/inputs?ref=transcript`, { token: a.worker.token });
    expect(transcript.text).toContain(`# Earlier run ${runId} (CANCELLED)`);
    expect(transcript.text).toContain("Which database?\n\n### Answer\n\n_Closed without an answer._");
    expect(transcript.text).not.toContain("_Not answered yet._");
  });

  it("resumes a dependent that failed with DEPENDENCY_FAILED once its upstream is resumed and DONE (R-8 AC3)", async () => {
    const a = await actors(h, "dependent");
    const upstream = await createTask(h, a.user.token);
    const upstreamRun = await failAtBuild(h, a, upstream);
    const downstream = await createTask(h, a.user.token, "quick", { depends_on: [upstream] });
    const blocked = await h.call("POST", `/tasks/${downstream}/start`, { token: a.user.token });
    expect(blocked.body).toMatchObject({ status: "FAILED", reason: "DEPENDENCY_FAILED" });

    const early = await h.call("POST", `/runs/${blocked.body.run_id}/resume`, { token: a.user.token });
    expect(early.status).toBe(201);
    expect(early.body).toMatchObject({ status: "FAILED", reason: "DEPENDENCY_FAILED", resumed_from_run_id: blocked.body.run_id });

    const resumedUp = await h.call("POST", `/runs/${upstreamRun}/resume`, { token: a.user.token });
    await done(h, a.worker.token, (await claimStep(h, a.worker.token, "build.plan")).attempt_id, { nodes: [] });
    await done(h, a.worker.token, (await claimStep(h, a.worker.token, "build.synthesis")).attempt_id, { stage_result: "PASS" });
    await done(h, a.worker.token, (await claimStep(h, a.worker.token, "deliver.synthesis")).attempt_id, { stage_result: "PASS" });
    expect((await runDetail(h, a.user.token, resumedUp.body.run_id)).status).toBe("DONE");

    const later = await h.call("POST", `/runs/${early.body.run_id}/resume`, { token: a.user.token });
    expect(later.status).toBe(201);
    expect(later.body).toMatchObject({ status: "RUNNING", resumed_from_run_id: early.body.run_id });
    await claimStep(h, a.worker.token, "only.synthesis");
  });
});
