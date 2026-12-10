import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { actors, claim, claimStep, done, startTask } from "../helpers/flow.ts";
import { createHarness, type Harness } from "../helpers/harness.ts";

describe("claim order and concurrency", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => {
    await h.close();
  });

  it("orders by task priority, then earlier run start", async () => {
    const a = await actors(h, "order");
    const low = await h.call("POST", "/tasks", { token: a.user.token, body: { content: "low", workflow: "quick", priority: "low" } });
    const medium = await h.call("POST", "/tasks", { token: a.user.token, body: { content: "medium", workflow: "quick" } });
    const high = await h.call("POST", "/tasks", { token: a.user.token, body: { content: "high", workflow: "quick", priority: "high" } });
    const medium2 = await h.call("POST", "/tasks", { token: a.user.token, body: { content: "medium 2", workflow: "quick" } });
    for (const task of [low, medium, high, medium2]) await h.call("POST", `/tasks/${task.body.task_id}/start`, { token: a.user.token });
    const order: string[] = [];
    for (let index = 0; index < 4; index += 1) {
      const work = await claim(h, a.worker.token);
      order.push(work.run.task_id);
    }
    expect(order).toEqual([high.body.task_id, medium.body.task_id, medium2.body.task_id, low.body.task_id]);
    expect(await claim(h, a.worker.token)).toBeNull();
  });

  it("never hands out the same step twice under parallel claims", async () => {
    const a = await actors(h, "parallel");
    const workers = await Promise.all([1, 2, 3, 4].map(async (index) => h.createWorker(a.user.userId, `p${index}`)));
    const runs = await Promise.all([1, 2].map(async () => startTask(h, a.user.token)));
    const plans = [await claimStep(h, a.worker.token, "intake.plan"), await claimStep(h, a.worker.token, "intake.plan")];
    for (const plan of plans) {
      await done(h, a.worker.token, plan.attempt_id, {
        nodes: Array.from({ length: 6 }, (_, node) => ({ id: `n${node}`, content: `node ${node}` })),
      });
    }
    const claimed: string[] = [];
    for (let round = 0; round < 6; round += 1) {
      const results = await Promise.all(
        workers.flatMap((worker) => [
          h.call("POST", "/claims", { token: worker.token, body: { mode: "personal" } }),
          h.call("POST", "/claims", { token: worker.token, body: { mode: "personal" } }),
        ]),
      );
      for (const result of results) if (result.status === 200) claimed.push(`${result.body.run.run_id}/${result.body.step.step_id}`);
      if (claimed.length >= 14) break;
    }
    expect(claimed.length).toBe(14);
    expect(new Set(claimed).size).toBe(claimed.length);
    const detail = await h.call("GET", `/runs/${runs[0]?.runId}`, { token: a.user.token });
    const running = detail.body.attempts.filter((attempt: { status: string }) => attempt.status === "RUNNING");
    expect(running).toHaveLength(7);
  });

  it("updates last_seen_at on claim and heartbeat", async () => {
    const a = await actors(h, "seen");
    await startTask(h, a.user.token, "quick");
    const work = await claim(h, a.worker.token);
    const before = await h.db.sql`select last_seen_at from workers where worker_id = ${a.worker.workerId}`;
    expect(before[0]?.["last_seen_at"]).toBeInstanceOf(Date);
    await h.call("POST", `/attempts/${work.attempt_id}/heartbeat`, { token: a.worker.token });
    const after = await h.db.sql`select last_seen_at from workers where worker_id = ${a.worker.workerId}`;
    expect(after[0]!["last_seen_at"].getTime()).toBeGreaterThanOrEqual(before[0]!["last_seen_at"].getTime());
  });
});
