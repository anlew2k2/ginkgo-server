import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { actors, claim, claimStep, createTask, done, runDetail, type Actors } from "../helpers/flow.ts";
import { createHarness, type Harness } from "../helpers/harness.ts";

describe("task depends_on DAG (FD3, FD4)", () => {
  let h: Harness;
  let a: Actors;
  beforeAll(async () => {
    h = await createHarness();
    a = await actors(h);
  });
  afterAll(async () => {
    await h.close();
  });

  it("exposes get_breakdown_guide", async () => {
    const guide = await h.call("GET", "/breakdown-guide", { token: a.user.token });
    expect(guide.status).toBe(200);
    expect(guide.body.version).toBe("2.0.0");
    expect(guide.body.sizes).toHaveLength(4);
    expect(guide.body.sizes.map((row: { size: string }) => row.size)).toEqual(["S", "M", "L", "XL"]);
  });

  it("rejects a dependency cycle", async () => {
    const first = await createTask(h, a.user.token);
    const second = await h.call("POST", "/tasks", {
      token: a.user.token,
      body: { content: "# Second\n", workflow: "simple", depends_on: [first] },
    });
    expect(second.status).toBe(201);
    const cycle = await h.call("PATCH", `/tasks/${first}`, {
      token: a.user.token,
      body: { depends_on: [second.body.task_id] },
    });
    expect(cycle.status).toBe(400);
    expect(cycle.body.error.code).toBe("INVALID_REQUEST");
  });

  it("starts WAITING_FOR_DEPS then promotes when the dependency DONE", async () => {
    const rootId = await createTask(h, a.user.token);
    const child = await h.call("POST", "/tasks", {
      token: a.user.token,
      body: { content: "# Child\nDepends on root.", workflow: "simple", depends_on: [rootId], size: "M" },
    });
    expect(child.status).toBe(201);
    expect(child.body.depends_on).toEqual([rootId]);
    expect(child.body.size).toBe("M");

    const childStart = await h.call("POST", `/tasks/${child.body.task_id}/start`, { token: a.user.token });
    expect(childStart.status).toBe(201);
    expect(childStart.body.status).toBe("WAITING_FOR_DEPS");
    expect(await claim(h, a.worker.token)).toBeNull();

    const rootStart = await h.call("POST", `/tasks/${rootId}/start`, { token: a.user.token });
    expect(rootStart.status).toBe(201);
    expect(rootStart.body.status).toBe("RUNNING");

    // Drive the root run to DONE (simple fixture: three stages).
    for (const stage of ["intake", "build", "deliver"] as const) {
      if (stage === "intake") {
        const plan = await claimStep(h, a.worker.token, "intake.plan");
        await done(h, a.worker.token, plan.attempt_id, { nodes: [] });
        const check = await claimStep(h, a.worker.token, "intake.check");
        await done(h, a.worker.token, check.attempt_id);
        const synthesis = await claimStep(h, a.worker.token, "intake.synthesis");
        await done(h, a.worker.token, synthesis.attempt_id, { stage_result: "PASS", result_md: "intake ok" });
      } else if (stage === "build") {
        const plan = await claimStep(h, a.worker.token, "build.plan");
        await done(h, a.worker.token, plan.attempt_id, { nodes: [] });
        const synthesis = await claimStep(h, a.worker.token, "build.synthesis");
        await done(h, a.worker.token, synthesis.attempt_id, { outcome: "NO_OP" });
      } else {
        const synthesis = await claimStep(h, a.worker.token, "deliver.synthesis");
        await done(h, a.worker.token, synthesis.attempt_id, { stage_result: "PASS", result_md: "root done" });
      }
    }

    const childView = await h.call("GET", `/tasks/${child.body.task_id}`, { token: a.user.token });
    expect(childView.status).toBe(200);
    expect(childView.body.status).toBe("IN_PROGRESS");
    expect(childView.body.reason).toBeNull();

    const childRun = await runDetail(h, a.user.token, childStart.body.run_id as string);
    expect(childRun.status).toBe("RUNNING");
    expect(childRun.stages.length).toBeGreaterThan(0);
    expect(childRun.stages[0]?.steps?.length).toBeGreaterThan(0);

    const first = await claim(h, a.worker.token);
    expect(first?.run?.run_id).toBe(childStart.body.run_id);
    // The dependent's steps read what the dependency delivered (upstream.md), right after the task.
    expect(first?.inputs?.map((input: { ref: string }) => input.ref).slice(0, 3)).toEqual(["task", "upstream", "transcript"]);
    const upstream = await h.call("GET", `/attempts/${first?.attempt_id}/inputs?ref=upstream`, { token: a.worker.token });
    expect(upstream.status).toBe(200);
    expect(upstream.text).toContain(`## Task \`${rootId}\``);
    expect(upstream.text).toContain("(DONE)");
    expect(upstream.text).toContain("root done");
  });

  it("fails the dependent when a dependency FAILED", async () => {
    const rootId = await createTask(h, a.user.token);
    const child = await h.call("POST", "/tasks", {
      token: a.user.token,
      body: { content: "# Child fail\n", workflow: "simple", depends_on: [rootId] },
    });
    expect(child.status).toBe(201);
    const childStart = await h.call("POST", `/tasks/${child.body.task_id}/start`, { token: a.user.token });
    expect(childStart.body.status).toBe("WAITING_FOR_DEPS");

    const rootStart = await h.call("POST", `/tasks/${rootId}/start`, { token: a.user.token });
    const plan = await claimStep(h, a.worker.token, "intake.plan");
    await h.call("POST", `/attempts/${plan.attempt_id}/complete`, {
      token: a.worker.token,
      body: {
        outcome: "FAILED",
        failure: { cause: "BLOCKED", detail: "cannot proceed" },
        workflow_version: "v1.0.0",
        result_md: "blocked",
      },
    });

    const childRun = await runDetail(h, a.user.token, childStart.body.run_id as string);
    expect(childRun.status).toBe("FAILED");
    expect(childRun.reason).toBe("DEPENDENCY_FAILED");
    expect(rootStart.status).toBe(201);
  });

  it("fans out DEPENDENCY_FAILED when start hits an already-failed dependency", async () => {
    const rootId = await createTask(h, a.user.token);
    const mid = await h.call("POST", "/tasks", {
      token: a.user.token,
      body: { content: "# Mid\n", workflow: "simple", depends_on: [rootId] },
    });
    const leaf = await h.call("POST", "/tasks", {
      token: a.user.token,
      body: { content: "# Leaf\n", workflow: "simple", depends_on: [mid.body.task_id] },
    });
    expect(mid.status).toBe(201);
    expect(leaf.status).toBe(201);

    const leafStart = await h.call("POST", `/tasks/${leaf.body.task_id}/start`, { token: a.user.token });
    expect(leafStart.body.status).toBe("WAITING_FOR_DEPS");

    const rootStart = await h.call("POST", `/tasks/${rootId}/start`, { token: a.user.token });
    const plan = await claimStep(h, a.worker.token, "intake.plan");
    await h.call("POST", `/attempts/${plan.attempt_id}/complete`, {
      token: a.worker.token,
      body: {
        outcome: "FAILED",
        failure: { cause: "BLOCKED", detail: "root blocked" },
        workflow_version: "v1.0.0",
        result_md: "blocked",
      },
    });
    expect(rootStart.status).toBe(201);

    const midStart = await h.call("POST", `/tasks/${mid.body.task_id}/start`, { token: a.user.token });
    expect(midStart.body.status).toBe("FAILED");
    expect(midStart.body.reason).toBe("DEPENDENCY_FAILED");

    const leafRun = await runDetail(h, a.user.token, leafStart.body.run_id as string);
    expect(leafRun.status).toBe("FAILED");
    expect(leafRun.reason).toBe("DEPENDENCY_FAILED");
  });
});
