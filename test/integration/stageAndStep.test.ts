// getStageResult and getStep (protocol §14): a stage's stored result with its result_kind, and one step with its
// instruction content, newest attempts and total; REST and MCP.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { actors, claimStep, complete, done, runDetail, startTask, stepOf, type Actors } from "../helpers/flow.ts";
import { createHarness, type CallResult, type Harness } from "../helpers/harness.ts";
import { callTool } from "../helpers/mcp.ts";

describe("getStageResult and getStep", () => {
  let h: Harness;
  let a: Actors;
  let users = 0;
  beforeAll(async () => {
    h = await createHarness();
  });
  beforeEach(async () => {
    users += 1;
    a = await actors(h, `drill-${users}`);
  });
  afterAll(async () => {
    await h.close();
  });

  async function get(path: string): Promise<CallResult> {
    return h.call("GET", path, { token: a.user.token });
  }

  /** The simple workflow's intake stage with a failed and a done plan attempt, a PLAN step and a REPLAN step. */
  async function plannedRun(): Promise<{ runId: string; failedId: string; planId: string }> {
    const { runId } = await startTask(h, a.user.token);
    const failed = await claimStep(h, a.worker.token, "intake.plan");
    await complete(h, a.worker.token, failed.attempt_id, { outcome: "FAILED", failure: { cause: "PROVIDER", detail: "rate limited" } });
    const plan = await claimStep(h, a.worker.token, "intake.plan");
    await done(h, a.worker.token, plan.attempt_id, { nodes: [{ id: "a", content: "do a" }] });
    for (const stepId of ["intake.check", "intake.a"]) await done(h, a.worker.token, (await claimStep(h, a.worker.token, stepId)).attempt_id);
    const synthesis = await claimStep(h, a.worker.token, "intake.synthesis");
    await done(h, a.worker.token, synthesis.attempt_id, { nodes: [{ id: "x", content: "do x" }] });
    return { runId, failedId: failed.attempt_id, planId: plan.attempt_id };
  }

  describe("getStageResult", () => {
    it("answers none without text while the stage runs, then synthesis with the stored result", async () => {
      const { runId } = await startTask(h, a.user.token, "quick");
      const running = await get(`/runs/${runId}/stages/only/result`);
      expect(running.status).toBe(200);
      expect(running.body).toEqual({
        run_id: runId,
        stage_id: "only",
        status: "RUNNING",
        opened_at: expect.any(String),
        closed_at: null,
        result_kind: "none",
        result_md: null,
      });

      const work = await claimStep(h, a.worker.token, "only.synthesis");
      await done(h, a.worker.token, work.attempt_id, { stage_result: "PASS", result_md: "# Final\n\nAll done." });
      const passed = await get(`/runs/${runId}/stages/only/result`);
      expect(passed.body).toMatchObject({ status: "PASS", result_kind: "synthesis", result_md: "# Final\n\nAll done." });
      expect(Date.parse(passed.body.closed_at)).toBeGreaterThanOrEqual(Date.parse(passed.body.opened_at));
      const detail = await runDetail(h, a.user.token, runId);
      expect(detail.stages[0]).toMatchObject({ opened_at: passed.body.opened_at, closed_at: passed.body.closed_at, result_kind: "synthesis" });
    });

    it("answers synthesis with the stored synthesis text of a NO_OP stage", async () => {
      const { runId } = await startTask(h, a.user.token, "quick");
      const work = await claimStep(h, a.worker.token, "only.synthesis");
      await done(h, a.worker.token, work.attempt_id, { stage_result: "NO_OP", result_md: "Nothing to do: already shipped." });
      const reply = await get(`/runs/${runId}/stages/only/result`);
      expect(reply.status).toBe(200);
      expect(reply.body).toMatchObject({ stage_id: "only", status: "NO_OP", result_kind: "synthesis", result_md: "Nothing to do: already shipped." });
      expect(Date.parse(reply.body.closed_at)).toBeGreaterThanOrEqual(Date.parse(reply.body.opened_at));
    });

    it("answers blocked_report with the report of a BLOCKED stage", async () => {
      const { runId } = await startTask(h, a.user.token, "quick");
      const work = await claimStep(h, a.worker.token, "only.synthesis");
      await complete(h, a.worker.token, work.attempt_id, { outcome: "FAILED", failure: { cause: "BLOCKED", detail: "no" }, result_md: "blocked report" });
      expect((await get(`/runs/${runId}/stages/only/result`)).body).toMatchObject({
        status: "FAILED",
        result_kind: "blocked_report",
        result_md: "blocked report",
      });
    });

    it("answers 404 for a stage the run does not have, and MCP answers what REST answers", async () => {
      const { runId } = await startTask(h, a.user.token);
      for (const stageId of ["build", "nope"]) {
        const reply = await get(`/runs/${runId}/stages/${stageId}/result`);
        expect({ stageId, status: reply.status, code: reply.body.error?.code }).toEqual({ stageId, status: 404, code: "NOT_FOUND" });
      }
      const rest = await get(`/runs/${runId}/stages/intake/result`);
      const tool = await callTool(h, a.user.token, "get_stage_result", { run_id: runId, stage_id: "intake" });
      expect(tool).toEqual({ isError: false, body: rest.body });
      expect((await callTool(h, a.user.token, "get_stage_result", { run_id: runId, stage_id: "nope" })).body.error.code).toBe("NOT_FOUND");
    });
  });

  describe("getStep", () => {
    it("answers the step as getRun shows it, with its stage, null content for a DECLARED step and its attempts", async () => {
      const { runId, failedId, planId } = await plannedRun();
      const reply = await get(`/runs/${runId}/steps/intake.plan`);
      expect(reply.status).toBe(200);
      const detail = await runDetail(h, a.user.token, runId);
      const runAttempts = detail.attempts.filter((attempt: { step_id: string }) => attempt.step_id === "intake.plan");
      expect(reply.body).toEqual({
        ...stepOf(detail, "intake.plan"),
        run_id: runId,
        stage_id: "intake",
        content: null,
        attempts: runAttempts,
        attempts_total: 2,
      });
      expect(reply.body.attempts.map((attempt: { attempt_id: string; number: number }) => [attempt.attempt_id, attempt.number])).toEqual([
        [failedId, 1],
        [planId, 2],
      ]);
      expect(reply.body.result_attempt_id).toBe(planId);
      expect(reply.text).not.toContain("result_md");
      expect(reply.text).not.toContain(`result of ${planId}`);
    });

    it("answers the stored instruction content of PLAN and REPLAN steps with their origin", async () => {
      const { runId } = await plannedRun();
      expect((await get(`/runs/${runId}/steps/intake.a`)).body).toMatchObject({
        source: "PLAN",
        content: "do a",
        origin_step_id: "intake.plan",
        attempts_total: 1,
      });
      expect((await get(`/runs/${runId}/steps/intake.x`)).body).toMatchObject({
        source: "REPLAN",
        content: "do x",
        origin_step_id: "intake.synthesis",
        attempts: [],
        attempts_total: 0,
      });
      expect((await get(`/runs/${runId}/steps/intake.synthesis`)).body).toMatchObject({ source: "DECLARED", content: null, stage_id: "intake" });
    });

    it("answers the newest 200 attempts, ascending, with the total and their numbers", async () => {
      const { runId } = await startTask(h, a.user.token, "quick");
      const first = await claimStep(h, a.worker.token, "only.synthesis");
      await complete(h, a.worker.token, first.attempt_id, { outcome: "FAILED", failure: { cause: "PROVIDER", detail: "x" } });
      // 249 more closed attempts of the same step, seeded directly in this test's own database.
      await h.db.sql`insert into attempts (run_id, step_id, worker_name, worker_version, status, lease_expires_at, started_at, finished_at, result_md)
        select ${runId}, 'only.synthesis', 'seed', '0.1.0', 'CANCELLED', now(), now() + n * interval '1 second', now() + n * interval '1 second', 'seeded'
        from generate_series(1, 249) as n`;
      const reply = await get(`/runs/${runId}/steps/only.synthesis`);
      expect(reply.status).toBe(200);
      expect(reply.body.attempts_total).toBe(250);
      expect(reply.body.attempts).toHaveLength(200);
      expect(reply.body.attempts.map((attempt: { number: number }) => attempt.number)).toEqual(Array.from({ length: 200 }, (_, index) => index + 51));
      const newest = await h.db.sql`select attempt_id from attempts where run_id = ${runId} order by started_at desc, attempt_id desc limit 1`;
      expect(reply.body.attempts.at(-1).attempt_id).toBe(newest[0]?.["attempt_id"]);
      expect(reply.body.attempts.some((attempt: { attempt_id: string }) => attempt.attempt_id === first.attempt_id)).toBe(false);
      expect(reply.text).not.toContain("seeded");
    });

    it("answers 404 for a step the run does not have, and MCP answers what REST answers", async () => {
      const { runId } = await startTask(h, a.user.token, "quick");
      for (const stepId of ["only.nope", "intake.plan"]) {
        const reply = await get(`/runs/${runId}/steps/${stepId}`);
        expect({ stepId, status: reply.status, code: reply.body.error?.code }).toEqual({ stepId, status: 404, code: "NOT_FOUND" });
      }
      const rest = await get(`/runs/${runId}/steps/only.synthesis`);
      const tool = await callTool(h, a.user.token, "get_step", { run_id: runId, step_id: "only.synthesis" });
      expect(tool).toEqual({ isError: false, body: rest.body });
      expect((await callTool(h, a.user.token, "get_step", { run_id: runId, step_id: "only.nope" })).body.error.code).toBe("NOT_FOUND");
    });
  });
});
