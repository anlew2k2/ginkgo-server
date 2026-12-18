// A19 (protocol §14): reads resolve ownership before they expire anything; a foreign id expires nothing.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { actors, claimStep, startTask, type Actors } from "../helpers/flow.ts";
import { createHarness, type Harness } from "../helpers/harness.ts";

interface LapsedRun {
  owner: Actors;
  taskId: string;
  runId: string;
  attemptId: string;
}

type Read = { method: string; path: (run: LapsedRun) => string; body?: unknown };

const READS: Record<string, Read> = {
  getTask: { method: "GET", path: (run) => `/tasks/${run.taskId}` },
  listRuns: { method: "GET", path: (run) => `/tasks/${run.taskId}/runs` },
  startTask: { method: "POST", path: (run) => `/tasks/${run.taskId}/start` },
  cancelTask: { method: "POST", path: (run) => `/tasks/${run.taskId}/cancel` },
  getRun: { method: "GET", path: (run) => `/runs/${run.runId}` },
  getRunResult: { method: "GET", path: (run) => `/runs/${run.runId}/result` },
  releaseRun: { method: "POST", path: (run) => `/runs/${run.runId}/release` },
  // API 3.4 reads authorize the same way: the drill-down reads, and the 501 stubs before they answer.
  getRunTimeline: { method: "GET", path: (run) => `/runs/${run.runId}/timeline` },
  getStageResult: { method: "GET", path: (run) => `/runs/${run.runId}/stages/only/result` },
  getStep: { method: "GET", path: (run) => `/runs/${run.runId}/steps/only.synthesis` },
  getAttempt: { method: "GET", path: (run) => `/attempts/${run.attemptId}` },
  listQuestions: { method: "GET", path: (run) => `/tasks/${run.taskId}/questions` },
};

describe("authorize-then-expire (A19)", () => {
  let h: Harness;
  let alice: Actors;
  let owners = 0;

  beforeAll(async () => {
    h = await createHarness();
    alice = await actors(h, "alice");
  });
  afterAll(async () => {
    await h.close();
  });

  /** A run of a fresh user whose only RUNNING attempt has a lapsed lease. */
  async function lapsedRun(): Promise<LapsedRun> {
    owners += 1;
    const owner = await actors(h, `owner-${owners}`);
    const { taskId, runId } = await startTask(h, owner.user.token, "quick");
    const work = await claimStep(h, owner.worker.token, "only.synthesis");
    await h.expireLease(work.attempt_id);
    return { owner, taskId, runId, attemptId: work.attempt_id };
  }

  async function attemptStatus(attemptId: string): Promise<string> {
    const rows = await h.db.sql`select status from attempts where attempt_id = ${attemptId}`;
    return String(rows[0]?.["status"]);
  }

  for (const [name, read] of Object.entries(READS)) {
    it(`${name}: a foreign id answers 404 and expires nothing; the owner's call expires the lapsed lease`, async () => {
      const run = await lapsedRun();
      const foreign = await h.call(read.method, read.path(run), { token: alice.user.token });
      expect(foreign.status).toBe(404);
      expect(foreign.body.error.code).toBe("NOT_FOUND");
      expect(await attemptStatus(run.attemptId)).toBe("RUNNING");

      await h.call(read.method, read.path(run), { token: run.owner.user.token });
      expect(await attemptStatus(run.attemptId)).toBe("LEASE_LOST");
    });
  }

  it("a missing id answers 404 on every read", async () => {
    const missing = "00000000-0000-4000-8000-000000000000";
    const run: LapsedRun = { owner: alice, taskId: missing, runId: missing, attemptId: missing };
    for (const read of Object.values(READS)) {
      expect((await h.call(read.method, read.path(run), { token: alice.user.token })).status).toBe(404);
    }
  });
});
