// getAttempt and getWorkflowVersion (protocol §14): one attempt of the caller's task with its result, never by worker;
// a cached workflow version, readable by any authenticated user and never fetched from the site; REST and MCP.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { actors, claimStep, complete, done, runDetail, startTask, type Actors } from "../helpers/flow.ts";
import { createHarness, type CallResult, type Harness } from "../helpers/harness.ts";
import { callTool } from "../helpers/mcp.ts";

const INTERNALS = ["request_hash", "response", "input_refs", "lease_expires_at", "lease_passed", "worker_id", "token_hash"];

describe("getAttempt and getWorkflowVersion", () => {
  let h: Harness;
  let a: Actors;
  let users = 0;
  beforeAll(async () => {
    h = await createHarness();
  });
  beforeEach(async () => {
    users += 1;
    a = await actors(h, `detail-${users}`);
  });
  afterAll(async () => {
    await h.close();
  });

  async function get(path: string, token = a.user.token): Promise<CallResult> {
    return h.call("GET", path, { token });
  }

  describe("getAttempt", () => {
    it("answers the attempt as getRun shows it, with run_id and its result_md, and no internals", async () => {
      const { runId } = await startTask(h, a.user.token, "quick");
      const failed = await claimStep(h, a.worker.token, "only.synthesis");
      await complete(h, a.worker.token, failed.attempt_id, { outcome: "FAILED", failure: { cause: "PROVIDER", detail: "rate limited" }, result_md: "partial" });
      const work = await claimStep(h, a.worker.token, "only.synthesis");
      await done(h, a.worker.token, work.attempt_id, { stage_result: "PASS", result_md: "# Result\n\nShipped." });

      const detail = await runDetail(h, a.user.token, runId);
      for (const [attemptId, resultMd, number] of [
        [failed.attempt_id, "partial", 1],
        [work.attempt_id, "# Result\n\nShipped.", 2],
      ] as const) {
        const reply = await get(`/attempts/${attemptId}`);
        expect(reply.status).toBe(200);
        const shown = detail.attempts.find((attempt: { attempt_id: string }) => attempt.attempt_id === attemptId);
        expect(reply.body).toEqual({ ...shown, run_id: runId, result_md: resultMd });
        expect(reply.body.number).toBe(number);
        for (const key of INTERNALS) expect(Object.keys(reply.body)).not.toContain(key);
      }
    });

    it("answers a running attempt with a null result, and the owner's read expires its lapsed lease", async () => {
      await startTask(h, a.user.token, "quick");
      const work = await claimStep(h, a.worker.token, "only.synthesis");
      expect((await get(`/attempts/${work.attempt_id}`)).body).toMatchObject({ status: "RUNNING", result_md: null, finished_at: null, number: 1 });
      await h.expireLease(work.attempt_id);
      expect((await get(`/attempts/${work.attempt_id}`)).body).toMatchObject({ status: "LEASE_LOST", result_md: null });
    });

    it("answers 404 to the user of a share-mode worker that ran another user's attempt", async () => {
      await startTask(h, a.user.token, "quick");
      const bob = await actors(h, `detail-bob-${users}`);
      const shared = await h.call("POST", "/claims", { token: bob.worker.token, body: { mode: "share" } });
      expect(shared.status).toBe(200);
      const attemptId: string = shared.body.attempt_id;
      const asBob = await get(`/attempts/${attemptId}`, bob.user.token);
      expect({ status: asBob.status, code: asBob.body.error?.code }).toEqual({ status: 404, code: "NOT_FOUND" });
      expect((await callTool(h, bob.user.token, "get_attempt", { attempt_id: attemptId })).body.error.code).toBe("NOT_FOUND");
      expect((await get(`/attempts/${attemptId}`)).body).toMatchObject({ attempt_id: attemptId, worker_name: `detail-bob-${users}-worker` });
    });

    it("answers 404 for an unknown id, 400 for a malformed one, and MCP answers what REST answers", async () => {
      expect((await get("/attempts/00000000-0000-4000-8000-000000000000")).status).toBe(404);
      expect((await get("/attempts/not-a-uuid")).status).toBe(400);
      await startTask(h, a.user.token, "quick");
      const work = await claimStep(h, a.worker.token, "only.synthesis");
      await done(h, a.worker.token, work.attempt_id, { stage_result: "PASS" });
      const rest = await get(`/attempts/${work.attempt_id}`);
      expect(await callTool(h, a.user.token, "get_attempt", { attempt_id: work.attempt_id })).toEqual({ isError: false, body: rest.body });
    });
  });

  describe("getWorkflowVersion", () => {
    it("answers the cached version as stored, to any authenticated user", async () => {
      await startTask(h, a.user.token, "simple");
      const rows = await h.db.sql`select slug, version, hash, description, index from workflow_versions where slug = 'simple' and version = 'v1.0.0'`;
      const stored = rows[0];
      expect(stored).toBeDefined();
      const reply = await get("/workflows/simple/versions/v1.0.0");
      expect(reply.status).toBe(200);
      expect(reply.body).toEqual({
        slug: "simple",
        version: "v1.0.0",
        hash: "sha256:569fc6f12f57b3d18402e578eb679b7cc240f1b77cfcf9ed059f600b5d6e18d0",
        description: stored?.["description"],
        index: stored?.["index"],
      });
      expect(reply.body.index.stages.map((stage: { id: string }) => stage.id)).toEqual(["intake", "build", "deliver"]);

      const stranger = await actors(h, `detail-stranger-${users}`);
      expect((await get("/workflows/simple/versions/v1.0.0", stranger.user.token)).body).toEqual(reply.body);
      expect(await callTool(h, stranger.user.token, "get_workflow_version", { slug: "simple", version: "v1.0.0" })).toEqual({
        isError: false,
        body: reply.body,
      });
    });

    it("answers 404 for a version that is not cached, even when the workflow site has it", async () => {
      await startTask(h, a.user.token, "quick");
      for (const path of ["/workflows/quick/versions/v1.1.0", "/workflows/quick/versions/v9.9.9", "/workflows/developer/versions/v2.10.0"]) {
        const reply = await get(path);
        expect({ path, status: reply.status, code: reply.body.error?.code }).toEqual({ path, status: 404, code: "NOT_FOUND" });
      }
      const cached = await h.db.sql`select version from workflow_versions where slug = 'quick' order by version`;
      expect(cached.map((row) => row["version"])).toEqual(["v1.0.0"]);
      expect((await callTool(h, a.user.token, "get_workflow_version", { slug: "quick", version: "v1.1.0" })).body.error.code).toBe("NOT_FOUND");
    });

    it("answers 400 for a malformed slug or version and 401 without a token", async () => {
      for (const path of ["/workflows/Quick/versions/v1.0.0", "/workflows/quick/versions/1.0.0", "/workflows/quick/versions/v1.0"]) {
        expect({ path, status: (await get(path)).status }).toEqual({ path, status: 400 });
      }
      expect((await h.call("GET", "/workflows/quick/versions/v1.0.0")).status).toBe(401);
    });
  });
});
