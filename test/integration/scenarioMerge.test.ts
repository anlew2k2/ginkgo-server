import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { actors, claim, claimStep, complete, done, REPO, runDetail, runIntakeWithWorkspace, SHA, startTask, stepOf, stepStatuses } from "../helpers/flow.ts";
import { createHarness, type Harness } from "../helpers/harness.ts";

describe("code-writing steps and the merge queue", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => {
    await h.close();
  });

  it("merges, adopts, resolves conflicts and rewires dependents", async () => {
    const a = await actors(h, "merger");
    const w = a.worker.token;
    const { runId } = await startTask(h, a.user.token);
    await runIntakeWithWorkspace(h, w);
    let detail = await runDetail(h, a.user.token, runId);
    expect(detail.workspaces).toEqual([
      { repository: REPO, base_branch: "main", base_commit: SHA("1"), integration_head: SHA("1"), integration_branch: "feature/thing" },
    ]);

    const plan = await claimStep(h, w, "build.plan");
    expect(plan.run.workspaces[0].integration_head).toBe(SHA("1"));
    expect(plan.run.intent).toBeNull();
    await done(h, w, plan.attempt_id, {
      nodes: [
        { id: "api", content: "api", writes_code: true, repository: REPO },
        { id: "ui", content: "ui", writes_code: true, repository: REPO, depends_on: ["api"] },
        { id: "e2e", content: "e2e", depends_on: ["ui"] },
      ],
    });

    const api = await claimStep(h, w, "build.api");
    expect(api.step.start_commit).toBe(SHA("1"));
    expect(api.step).toMatchObject({ writes_code: true, repository: REPO });
    await done(h, w, api.attempt_id, { git: { head_commit: SHA("2") } });
    detail = await runDetail(h, a.user.token, runId);
    expect(stepOf(detail, "build.api")).toMatchObject({ status: "DONE", merge_state: "PENDING", head_commit: SHA("2") });
    expect(stepOf(detail, "build.ui").status).toBe("PENDING");

    const merge = await claim(h, w);
    expect(merge).toMatchObject({ kind: "MERGE", step: null, inputs: [] });
    expect(merge.merge).toEqual({
      repositories: [
        {
          repository: REPO,
          integration_branch: "feature/thing",
          integration_head: SHA("1"),
          pending_merge: null,
          pending: [{ step_id: "build.api", branch: `ginkgo/${runId}/build.api`, head_commit: SHA("2") }],
        },
      ],
    });
    expect(await claim(h, w)).toBeNull();

    const wrongBase = await h.call("POST", `/attempts/${merge.attempt_id}/pending-merge`, {
      token: w,
      body: { step_id: "build.api", head: SHA("3"), base: SHA("9") },
    });
    expect(wrongBase.status).toBe(409);
    expect(wrongBase.body.error.code).toBe("INTEGRATION_HEAD_MISMATCH");
    const pending = await h.call("POST", `/attempts/${merge.attempt_id}/pending-merge`, {
      token: w,
      body: { step_id: "build.api", head: SHA("3"), base: SHA("1") },
    });
    expect(pending.body.repositories[0].pending_merge).toEqual({ step_id: "build.api", head: SHA("3"), base: SHA("1") });
    const wrongHead = await h.call("POST", `/attempts/${merge.attempt_id}/merged`, { token: w, body: { step_id: "build.api", head: SHA("4") } });
    expect(wrongHead.body.error.code).toBe("INTEGRATION_HEAD_MISMATCH");
    const merged = await h.call("POST", `/attempts/${merge.attempt_id}/merged`, { token: w, body: { step_id: "build.api", head: SHA("3") } });
    expect(merged.body).toEqual({
      repositories: [{ repository: REPO, integration_branch: "feature/thing", integration_head: SHA("3"), pending_merge: null, pending: [] }],
    });
    const replay = await h.call("POST", `/attempts/${merge.attempt_id}/merged`, { token: w, body: { step_id: "build.api", head: SHA("3") } });
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual(merged.body);
    detail = await runDetail(h, a.user.token, runId);
    expect(stepStatuses(detail)["build.ui"]).toBe("READY");
    const stepComplete = await complete(h, w, merge.attempt_id, { outcome: "DONE", nodes: [] });
    expect(stepComplete.status).toBe(400);
    expect((await done(h, w, merge.attempt_id)).step_status).toBeNull();

    const ui = await claimStep(h, w, "build.ui");
    expect(ui.step.start_commit).toBe(SHA("3"));
    await done(h, w, ui.attempt_id, { git: { head_commit: SHA("5") } });
    const merge2 = await claim(h, w);
    expect(merge2.kind).toBe("MERGE");
    const conflict = await h.call("POST", `/attempts/${merge2.attempt_id}/conflict`, { token: w, body: { step_id: "build.ui" } });
    expect(conflict.status).toBe(200);
    expect(conflict.body.resolve_step_id).toBe("build.ui.resolve-1");
    const conflictReplay = await h.call("POST", `/attempts/${merge2.attempt_id}/conflict`, { token: w, body: { step_id: "build.ui" } });
    expect(conflictReplay.body.resolve_step_id).toBe("build.ui.resolve-1");
    detail = await runDetail(h, a.user.token, runId);
    expect(stepOf(detail, "build.ui").merge_state).toBe("CONFLICT");
    expect(stepOf(detail, "build.e2e").depends_on).toEqual(["build.ui", "build.ui.resolve-1"]);
    expect(stepOf(detail, "build.ui.resolve-1")).toMatchObject({
      type: "resolve",
      source: "RESOLVE",
      writes_code: true,
      repository: REPO,
      status: "READY",
      depends_on: [],
    });
    await done(h, w, merge2.attempt_id);

    const resolve = await claimStep(h, w, "build.ui.resolve-1");
    expect(resolve.step.resolves).toEqual({ step_id: "build.ui", branch: `ginkgo/${runId}/build.ui`, head_commit: SHA("5") });
    expect(resolve.step.start_commit).toBe(SHA("3"));
    expect(resolve.step.local_id).toBe("ui.resolve-1");
    expect(resolve.inputs.map((input: { ref: string }) => input.ref)).toContain("deps/build.ui");
    await done(h, w, resolve.attempt_id, { git: { head_commit: SHA("6") } });
    const merge3 = await claim(h, w);
    const adopt = await h.call("POST", `/attempts/${merge3.attempt_id}/adopt`, { token: w, body: { step_id: "build.ui.resolve-1", head: SHA("7") } });
    expect(adopt.body.repositories[0].integration_head).toBe(SHA("7"));
    const adoptReplay = await h.call("POST", `/attempts/${merge3.attempt_id}/adopt`, { token: w, body: { step_id: "build.ui.resolve-1", head: SHA("7") } });
    expect(adoptReplay.status).toBe(200);
    const adoptOther = await h.call("POST", `/attempts/${merge3.attempt_id}/adopt`, { token: w, body: { step_id: "build.api", head: SHA("8") } });
    expect(adoptOther.body.error.code).toBe("INVALID_STATE");
    await done(h, w, merge3.attempt_id);

    detail = await runDetail(h, a.user.token, runId);
    expect(stepStatuses(detail)).toMatchObject({ "build.e2e": "READY", "build.synthesis": "PENDING" });
    const e2e = await claimStep(h, w, "build.e2e");
    await done(h, w, e2e.attempt_id);
    const synthesis = await claimStep(h, w, "build.synthesis");
    expect(synthesis.run.workspaces[0].integration_head).toBe(SHA("7"));
    await done(h, w, synthesis.attempt_id, { stage_result: "PASS" });
    const deliver = await claimStep(h, w, "deliver.synthesis");
    const branch = { repository: REPO, branch: "feature/thing", commit: SHA("7") };
    const ack = await done(h, w, deliver.attempt_id, { stage_result: "PASS", result_md: "delivered", git: { branches_delivered: [branch] } });
    expect(ack.run_status).toBe("DONE");
    const result = await h.call("GET", `/runs/${runId}/result`, { token: a.user.token });
    expect(result.body).toMatchObject({ status: "DONE", result_md: "delivered", branches: [branch] });
    const run = await h.call("GET", `/runs/${runId}`, { token: a.user.token });
    expect(run.body.reason).toBe("BRANCH_DELIVERED");
  });

  it("fails the run with MERGE_FAILED after three MERGE failures, counting lease loss", async () => {
    const a = await actors(h, "flaky");
    const w = a.worker.token;
    const { runId, taskId } = await startTask(h, a.user.token);
    await runIntakeWithWorkspace(h, w);
    const plan = await claimStep(h, w, "build.plan");
    await done(h, w, plan.attempt_id, {
      nodes: [
        { id: "api", content: "api", writes_code: true, repository: REPO },
        { id: "doc", content: "doc" },
      ],
    });
    const api = await claimStep(h, w, "build.api");
    await done(h, w, api.attempt_id, { git: { head_commit: SHA("2") } });

    const first = await claim(h, w);
    expect(first.kind).toBe("MERGE");
    await complete(h, w, first.attempt_id, { outcome: "FAILED", failure: { cause: "GIT", detail: "push rejected" } });
    const second = await claim(h, w);
    expect(second.kind).toBe("MERGE");
    await h.expireLease(second.attempt_id);
    const lost = await h.call("POST", `/attempts/${second.attempt_id}/pending-merge`, {
      token: w,
      body: { step_id: "build.api", head: SHA("3"), base: SHA("1") },
    });
    expect(lost.status).toBe(409);
    expect(lost.body.error.code).toBe("LEASE_LOST");
    const third = await claim(h, w);
    expect(third.kind).toBe("MERGE");
    const ack = await complete(h, w, third.attempt_id, { outcome: "FAILED", failure: { cause: "HARNESS", detail: "x" } });
    expect(ack.body.run_status).toBe("FAILED");
    const detail = await runDetail(h, a.user.token, runId);
    expect(detail.reason).toBe("MERGE_FAILED");
    expect(stepOf(detail, "build.api").merge_state).toBe("ABANDONED");
    expect(stepOf(detail, "build.doc").status).toBe("CANCELLED");
    expect(detail.stages[1].status).toBe("FAILED");
    const task = await h.call("GET", `/tasks/${taskId}`, { token: a.user.token });
    expect(task.body).toMatchObject({ status: "FAILED", reason: "MERGE_FAILED" });
  });

  it("fails the run on INTEGRATION_DIVERGED and START_COMMIT_MISSING without counting", async () => {
    const a = await actors(h, "diverged");
    const w = a.worker.token;
    const first = await startTask(h, a.user.token);
    await runIntakeWithWorkspace(h, w);
    const plan = await claimStep(h, w, "build.plan");
    await done(h, w, plan.attempt_id, { nodes: [{ id: "api", content: "api", writes_code: true, repository: REPO }] });
    const api = await claimStep(h, w, "build.api");
    await done(h, w, api.attempt_id, { git: { head_commit: SHA("2") } });
    const merge = await claim(h, w);
    const ack = await complete(h, w, merge.attempt_id, { outcome: "FAILED", failure: { cause: "INTEGRATION_DIVERGED", detail: "origin moved" } });
    expect(ack.body.run_status).toBe("FAILED");
    expect((await runDetail(h, a.user.token, first.runId)).reason).toBe("INTEGRATION_DIVERGED");

    const second = await startTask(h, a.user.token);
    await runIntakeWithWorkspace(h, w);
    const plan2 = await claimStep(h, w, "build.plan");
    await done(h, w, plan2.attempt_id, { nodes: [{ id: "api", content: "api", writes_code: true, repository: REPO }] });
    const api2 = await claimStep(h, w, "build.api");
    const failed = await complete(h, w, api2.attempt_id, { outcome: "FAILED", failure: { cause: "START_COMMIT_MISSING", detail: "gone" } });
    expect(failed.body).toMatchObject({ status: "FAILED", step_status: "FAILED", run_status: "FAILED" });
    const detail = await runDetail(h, a.user.token, second.runId);
    expect(detail.reason).toBe("START_COMMIT_MISSING");
    expect(stepOf(detail, "build.api").failed_attempts).toBe(0);
  });
});
