// API 3.4 listWorkers (GET /workers, protocol §14): the caller's workers with the work they carry for the caller, and
// counts of the work they carry for other users' tasks (share mode). Never a token hash. Read-only cases share one
// fixture; every case that writes builds its own data.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { actors, startTask, type Actors } from "../helpers/flow.ts";
import { createHarness, type CallResult, type Harness } from "../helpers/harness.ts";
import { attemptStatus, holderOf, iso, lapsedHold, must } from "../helpers/monitoring.ts";

async function claimAs(h: Harness, token: string, mode: "personal" | "share", workerVersion: string): Promise<CallResult["body"]> {
  return must(await h.call("POST", "/claims", { token, body: { mode }, workerVersion }), 200, `claim ${mode}`).body;
}

describe("listWorkers", () => {
  let h: Harness;
  let alice: Actors;
  let bob: Actors;
  let idle: { workerId: string; token: string };
  let mine: { taskId: string; runId: string; attemptId: string };
  let foreign: { runId: string; attemptId: string };

  beforeAll(async () => {
    h = await createHarness();
    alice = await actors(h, "alice");
    idle = await h.createWorker(alice.user.userId, "alice-idle");
    bob = await actors(h, "bob");
    const bobRun = await startTask(h, bob.user.token, "quick");
    const aliceRun = await startTask(h, alice.user.token, "quick");
    // The later attempt reports the lower version: last_version follows recency, not version order.
    const own = await claimAs(h, alice.worker.token, "personal", "0.2.0");
    const shared = await claimAs(h, alice.worker.token, "share", "0.1.0");
    if (own.run.run_id !== aliceRun.runId || shared.run.run_id !== bobRun.runId) throw new Error("the claims took unexpected runs");
    mine = { ...aliceRun, attemptId: own.attempt_id };
    foreign = { runId: bobRun.runId, attemptId: shared.attempt_id };
  });
  afterAll(async () => {
    await h.close();
  });

  async function row(sql: string, id: string): Promise<Record<string, unknown>> {
    const rows = await h.db.sql.unsafe(sql, [id]);
    return rows[0] ?? {};
  }

  it("lists the caller's workers oldest first, with their work for the caller and counts of foreign work (AC7)", async () => {
    const reply = await h.call("GET", "/workers", { token: alice.user.token });
    expect(reply.status).toBe(200);
    expect(reply.body.truncated).toBe(false);
    expect(Date.parse(reply.body.as_of)).not.toBeNaN();
    const worker = await row("select * from workers where worker_id = $1", alice.worker.workerId);
    const run = await row("select hold_expires_at from runs where run_id = $1", mine.runId);
    const attempt = await row("select started_at, lease_expires_at from attempts where attempt_id = $1", mine.attemptId);
    const idleRow = await row("select created_at from workers where worker_id = $1", idle.workerId);
    expect(reply.body.workers).toEqual([
      {
        worker_id: alice.worker.workerId,
        name: "alice-worker",
        last_seen_at: iso(worker["last_seen_at"]),
        last_version: "0.1.0",
        created_at: iso(worker["created_at"]),
        held_runs: [{ run_id: mine.runId, task_id: mine.taskId, hold_expires_at: iso(run["hold_expires_at"]) }],
        held_run_count: 1,
        running_attempts: [
          {
            attempt_id: mine.attemptId,
            run_id: mine.runId,
            step_id: "only.synthesis",
            started_at: iso(attempt["started_at"]),
            lease_expires_at: iso(attempt["lease_expires_at"]),
          },
        ],
        running_attempt_count: 1,
        foreign_held_run_count: 1,
        foreign_running_attempt_count: 1,
      },
      {
        worker_id: idle.workerId,
        name: "alice-idle",
        last_seen_at: null,
        last_version: null,
        created_at: iso(idleRow["created_at"]),
        held_runs: [],
        held_run_count: 0,
        running_attempts: [],
        running_attempt_count: 0,
        foreign_held_run_count: 0,
        foreign_running_attempt_count: 0,
      },
    ]);
    const hashes = await h.db.sql`select token_hash from workers`;
    for (const hash of hashes) expect(reply.text).not.toContain(String(hash["token_hash"]));
    expect(reply.text).not.toContain(foreign.runId);
    expect(reply.text).not.toContain(foreign.attemptId);
    expect(reply.text).not.toContain("token_hash");
    expect(reply.text).not.toContain("response");
  });

  it("shows another user only their own workers, without the work other users' workers carry for them", async () => {
    const reply = await h.call("GET", "/workers", { token: bob.user.token });
    expect(reply.status).toBe(200);
    expect(reply.body.workers).toHaveLength(1);
    expect(reply.body.workers[0]).toMatchObject({
      worker_id: bob.worker.workerId,
      held_runs: [],
      held_run_count: 0,
      running_attempt_count: 0,
      foreign_held_run_count: 0,
      foreign_running_attempt_count: 0,
    });
  });

  it("a finished run is no longer held", async () => {
    const carol = await actors(h, "carol");
    const dave = await actors(h, "dave");
    await startTask(h, dave.user.token, "quick");
    await startTask(h, carol.user.token, "quick");
    const own = await claimAs(h, carol.worker.token, "personal", "0.1.0");
    await claimAs(h, carol.worker.token, "share", "0.1.0");
    must(
      await h.call("POST", `/attempts/${own.attempt_id}/complete`, {
        token: carol.worker.token,
        body: { workflow_version: "v1.0.0", outcome: "DONE", result_md: "done", stage_result: "PASS" },
      }),
      200,
      "complete",
    );
    const reply = await h.call("GET", "/workers", { token: carol.user.token });
    expect(reply.body.workers[0]).toMatchObject({
      held_runs: [],
      held_run_count: 0,
      running_attempts: [],
      running_attempt_count: 0,
      foreign_held_run_count: 1,
    });
  });

  it("answers 401 without a user token", async () => {
    expect((await h.call("GET", "/workers")).status).toBe(401);
    expect((await h.call("GET", "/workers", { token: alice.worker.token })).status).toBe(401);
  });
});

describe("listWorkers caps and expiry", () => {
  let h: Harness;

  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => {
    await h.close();
  });

  it("caps nested lists at 100 items while counting every item (AC7)", async () => {
    const capper = await actors(h, "capper");
    for (let index = 0; index < 101; index += 1) await startTask(h, capper.user.token, "simple");
    // Fixture through the table: the user's 101 runs held by the worker, each with a RUNNING attempt of its READY step.
    await h.db.sql`update runs set worker_id = ${capper.worker.workerId}, hold_expires_at = clock_timestamp() + interval '1 hour'
      where task_id in (select task_id from tasks where user_id = ${capper.user.userId})`;
    await h.db.sql`insert into attempts (run_id, step_id, worker_id, worker_name, worker_version, status, lease_expires_at)
      select r.run_id, 'intake.plan', ${capper.worker.workerId}, 'capper-worker', '0.1.0', 'RUNNING', clock_timestamp() + interval '1 hour'
      from runs r join tasks t on t.task_id = r.task_id where t.user_id = ${capper.user.userId}`;
    const reply = await h.call("GET", "/workers", { token: capper.user.token });
    expect(reply.status).toBe(200);
    expect(reply.body.workers[0]).toMatchObject({ held_run_count: 101, running_attempt_count: 101 });
    expect(reply.body.workers[0].held_runs).toHaveLength(100);
    expect(reply.body.workers[0].running_attempts).toHaveLength(100);
  });

  it("lists at most 200 workers and says when there are more (AC7)", async () => {
    const many = await actors(h, "many");
    for (let index = 0; index < 200; index += 1) await h.createWorker(many.user.userId, `extra-${String(index).padStart(3, "0")}`);
    const reply = await h.call("GET", "/workers", { token: many.user.token });
    expect(reply.status).toBe(200);
    expect(reply.body.truncated).toBe(true);
    expect(reply.body.workers).toHaveLength(200);
    expect(reply.body.workers[0].worker_id).toBe(many.worker.workerId);
    expect(reply.body.workers.at(-1).name).toBe("extra-198");
  });

  it("expires the caller's lapsed lease before reading and leaves another user's alone (AC4)", async () => {
    const carol = await actors(h, "carol");
    const dave = await actors(h, "dave");
    await startTask(h, carol.user.token, "quick");
    const carolAttempt = (await claimAs(h, carol.worker.token, "personal", "0.1.0")).attempt_id;
    await startTask(h, dave.user.token, "quick");
    const daveAttempt = (await claimAs(h, dave.worker.token, "personal", "0.1.0")).attempt_id;
    await h.expireLease(carolAttempt);
    await h.expireLease(daveAttempt);
    const reply = await h.call("GET", "/workers", { token: carol.user.token });
    expect(reply.status).toBe(200);
    expect(reply.body.workers[0]).toMatchObject({ running_attempts: [], running_attempt_count: 0 });
    expect(await attemptStatus(h, carolAttempt)).toBe("LEASE_LOST");
    expect(await attemptStatus(h, daveAttempt)).toBe("RUNNING");
  });

  it("clears the caller's lapsed hold of a run with no running attempt and leaves another user's lapsed hold alone (AC4)", async () => {
    const erin = await actors(h, "erin");
    const frank = await actors(h, "frank");
    const mine = await startTask(h, erin.user.token, "simple");
    const theirs = await startTask(h, frank.user.token, "simple");
    await lapsedHold(h, mine.runId, erin.worker.workerId);
    await lapsedHold(h, theirs.runId, frank.worker.workerId);
    const reply = await h.call("GET", "/workers", { token: erin.user.token });
    expect(reply.status).toBe(200);
    expect(reply.body.workers[0]).toMatchObject({ held_runs: [], held_run_count: 0 });
    expect(await holderOf(h, mine.runId)).toBeNull();
    expect(await holderOf(h, theirs.runId)).toBe(frank.worker.workerId);
  });
});
