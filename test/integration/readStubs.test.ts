// API 3.4 routes (protocol §14): every one is routed, authenticated, path-validated and ownership-checked; those whose
// handlers the monitoring-reads task builds still answer 501 NOT_IMPLEMENTED over REST and MCP.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { actors, claimStep, startTask, type Actors } from "../helpers/flow.ts";
import { createHarness, type Harness } from "../helpers/harness.ts";
import { callTool, rpc } from "../helpers/mcp.ts";

describe("API 3.4 read routes before their handlers", () => {
  let h: Harness;
  let a: Actors;
  let taskId: string;
  let runId: string;
  let attemptId: string;

  beforeAll(async () => {
    h = await createHarness();
    a = await actors(h, "stubs");
    ({ taskId, runId } = await startTask(h, a.user.token, "quick"));
    attemptId = (await claimStep(h, a.worker.token, "only.synthesis")).attempt_id;
  });
  afterAll(async () => {
    await h.close();
  });

  /** Routes still answering 501. */
  const stubs = (): string[] => [
    "/runs",
    "/runs?status=RUNNING&limit=5",
    `/tasks/${taskId}/questions`,
    `/tasks/${taskId}/questions?run_id=${runId}`,
    "/workers",
    `/runs/${runId}/stages/only/result`,
    `/runs/${runId}/steps/only.synthesis`,
    `/attempts/${attemptId}`,
    "/workflows/quick/versions/v1.0.0",
  ];
  /** MCP tools still answering NOT_IMPLEMENTED. */
  const stubTools = ["search_runs", "list_questions", "list_workers", "get_stage_result", "get_step", "get_attempt", "get_workflow_version"];

  const paths = (): string[] => [
    "/runs",
    "/runs?status=RUNNING&limit=5",
    `/runs/${runId}/timeline`,
    `/runs/${runId}/timeline?after=t0.e0`,
    `/runs/${runId}/stages/only/result`,
    `/runs/${runId}/steps/only.synthesis`,
    `/attempts/${attemptId}`,
    `/tasks/${taskId}/questions`,
    `/tasks/${taskId}/questions?run_id=${runId}`,
    "/workers",
    "/workflows/quick/versions/v1.0.0",
    "/workflows/developer/versions/v2.10.0",
  ];

  it("answers 501 NOT_IMPLEMENTED to the owner on every route not built yet", async () => {
    for (const path of stubs()) {
      const reply = await h.call("GET", path, { token: a.user.token });
      expect({ path, status: reply.status, code: reply.body.error?.code }).toEqual({ path, status: 501, code: "NOT_IMPLEMENTED" });
    }
  });

  it("answers 401 without a token", async () => {
    for (const path of paths()) {
      const reply = await h.call("GET", path);
      expect({ path, status: reply.status }).toEqual({ path, status: 401 });
    }
  });

  it("validates path parameters by kind: slug and version 400, attempt id 400, stage and step 404, other ids 404", async () => {
    const cases: Array<[string, number]> = [
      ["/workflows/Quick/versions/v1.0.0", 400],
      ["/workflows/quick_flow/versions/v1.0.0", 400],
      ["/workflows/quick/versions/1.0.0", 400],
      ["/workflows/quick/versions/v1.0", 400],
      ["/workflows/quick/versions/v01.0.0", 400],
      ["/attempts/not-a-uuid", 400],
      [`/runs/${runId}/stages/Only/result`, 404],
      [`/runs/${runId}/stages/only.x/result`, 404],
      [`/runs/${runId}/steps/only`, 404],
      [`/runs/${runId}/steps/Only.synthesis`, 404],
      ["/runs/not-a-uuid/timeline", 404],
      ["/runs/not-a-uuid/steps/only.synthesis", 404],
      ["/tasks/not-a-uuid/questions", 404],
    ];
    for (const [path, status] of cases) {
      const reply = await h.call("GET", path, { token: a.user.token });
      expect({ path, status: reply.status }).toEqual({ path, status });
    }
  });

  it("answers 404 for another user's or a missing task, run or attempt before 501", async () => {
    const bob = await actors(h, "stubs-bob");
    const missing = "00000000-0000-4000-8000-000000000000";
    const foreign = [
      `/runs/${runId}/timeline`,
      `/runs/${runId}/stages/only/result`,
      `/runs/${runId}/steps/only.synthesis`,
      `/attempts/${attemptId}`,
      `/tasks/${taskId}/questions`,
    ];
    for (const path of [...foreign, ...foreign.map((owned) => owned.replace(runId, missing).replace(taskId, missing).replace(attemptId, missing))]) {
      const reply = await h.call("GET", path, { token: bob.user.token });
      expect({ path, status: reply.status, code: reply.body.error?.code }).toEqual({ path, status: 404, code: "NOT_FOUND" });
    }
  });

  it("lists the MCP tool of each new operation; one not built answers NOT_IMPLEMENTED; a foreign id answers NOT_FOUND", async () => {
    const tools = await rpc(h, a.user.token, "tools/list", {});
    const names: string[] = tools.message.result.tools.map((tool: { name: string }) => tool.name);
    const added = ["search_runs", "get_run_timeline", "get_stage_result", "get_step", "get_attempt", "list_questions", "list_workers", "get_workflow_version"];
    expect(names).toEqual(expect.arrayContaining(added));

    const owned: Record<string, Record<string, unknown>> = {
      search_runs: { status: "RUNNING" },
      get_run_timeline: { run_id: runId, after: "t0.e0" },
      get_stage_result: { run_id: runId, stage_id: "only" },
      get_step: { run_id: runId, step_id: "only.synthesis" },
      get_attempt: { attempt_id: attemptId },
      list_questions: { task_id: taskId },
      list_workers: {},
      get_workflow_version: { slug: "quick", version: "v1.0.0" },
    };
    for (const [name, args] of Object.entries(owned).filter(([candidate]) => stubTools.includes(candidate))) {
      const result = await callTool(h, a.user.token, name, args);
      expect({ name, isError: result.isError, code: result.body.error?.code }).toEqual({ name, isError: true, code: "NOT_IMPLEMENTED" });
    }
    const bob = await actors(h, "stubs-mcp-bob");
    for (const name of ["get_run_timeline", "get_stage_result", "get_step", "get_attempt", "list_questions"]) {
      const result = await callTool(h, bob.user.token, name, owned[name] ?? {});
      expect({ name, code: result.body.error?.code }).toEqual({ name, code: "NOT_FOUND" });
    }
    const runReply = await callTool(h, a.user.token, "get_run", { run_id: runId });
    expect(runReply.body).toMatchObject({ run_id: runId, watermark: { transition_id: expect.any(String), event_id: "0" } });
    expect(Date.parse(runReply.body.as_of)).not.toBeNaN();
  });
});
