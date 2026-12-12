import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { actors, claim, startTask } from "../helpers/flow.ts";
import { createHarness, type Harness } from "../helpers/harness.ts";

describe("claim order and concurrency", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => {
    await h.close();
  });

  it("hands unheld runs out by task priority, then earlier run start", async () => {
    const a = await actors(h, "order");
    const low = await h.call("POST", "/tasks", { token: a.user.token, body: { content: "low", workflow: "quick", priority: "low" } });
    const medium = await h.call("POST", "/tasks", { token: a.user.token, body: { content: "medium", workflow: "quick" } });
    const high = await h.call("POST", "/tasks", { token: a.user.token, body: { content: "high", workflow: "quick", priority: "high" } });
    const medium2 = await h.call("POST", "/tasks", { token: a.user.token, body: { content: "medium 2", workflow: "quick" } });
    for (const task of [low, medium, high, medium2]) await h.call("POST", `/tasks/${task.body.task_id}/start`, { token: a.user.token });
    const workers = await Promise.all([1, 2, 3, 4, 5].map(async (index) => h.createWorker(a.user.userId, `order-${index}`)));
    const order: string[] = [];
    for (const worker of workers.slice(0, 4)) {
      const work = await claim(h, worker.token);
      order.push(work.run.task_id);
    }
    expect(order).toEqual([high.body.task_id, medium.body.task_id, medium2.body.task_id, low.body.task_id]);
    expect(await claim(h, workers[4]!.token)).toBeNull();
    expect(await claim(h, a.worker.token)).toBeNull();
  });

  it("never hands out a run twice, two steps of one run, or a third attempt to a worker under parallel claims", async () => {
    const a = await actors(h, "parallel");
    const workers = await Promise.all([1, 2, 3, 4].map(async (index) => h.createWorker(a.user.userId, `p${index}`)));
    const runs = await Promise.all([1, 2, 3].map(async () => startTask(h, a.user.token)));
    const claimed: Array<{ run: string; step: string; worker: string }> = [];
    for (let round = 0; round < 10 && claimed.length < 3; round += 1) {
      const results = await Promise.all(
        workers.flatMap((worker) =>
          [1, 2].map(async () => ({ worker: worker.workerId, result: await h.call("POST", "/claims", { token: worker.token, body: { mode: "personal" } }) })),
        ),
      );
      for (const { worker, result } of results) {
        if (result.status === 200) claimed.push({ run: result.body.run.run_id, step: result.body.step.step_id, worker });
      }
    }
    expect(claimed).toHaveLength(3);
    expect(new Set(claimed.map((item) => item.run))).toEqual(new Set(runs.map((run) => run.runId)));
    // NG8: a worker may take several runs, but never runs more than two attempts at once.
    for (const worker of workers) expect(claimed.filter((item) => item.worker === worker.workerId).length).toBeLessThanOrEqual(2);
    const holders = await h.db.sql`select run_id, worker_id from runs where run_id = any(${runs.map((run) => run.runId)}::uuid[])`;
    for (const row of holders) expect(claimed).toContainEqual(expect.objectContaining({ run: row["run_id"], worker: row["worker_id"] }));
    for (const worker of workers) expect(await claim(h, worker.token)).toBeNull();
  });

  it("runs at most two attempts per worker, also when its claims arrive together (NG8)", async () => {
    const a = await actors(h, "pair");
    const runs = await Promise.all([1, 2, 3].map(async () => startTask(h, a.user.token, "quick")));
    const results = await Promise.all([1, 2, 3, 4].map(async () => h.call("POST", "/claims", { token: a.worker.token, body: { mode: "personal" } })));
    const claimed = results.filter((result) => result.status === 200).map((result) => result.body.run.run_id as string);
    expect(claimed).toHaveLength(2);
    expect(new Set(claimed).size).toBe(2);
    const held = await h.db.sql`select count(*)::int as count from runs where worker_id = ${a.worker.workerId}`;
    expect(held[0]?.["count"]).toBe(2);
    expect(runs.map((run) => run.runId)).toEqual(expect.arrayContaining(claimed));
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
