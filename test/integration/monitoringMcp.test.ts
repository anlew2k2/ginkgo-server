// MCP parity of the API 3.4 monitoring reads (A4, docs/mcp.md): search_runs, list_questions and list_workers take the
// REST inputs under the same names and return the REST bodies and error codes.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { actors, claimStep, complete, startTask, type Actors } from "../helpers/flow.ts";
import { createHarness, type CallResult, type Harness } from "../helpers/harness.ts";
import { callTool, rpc } from "../helpers/mcp.ts";

function must(reply: CallResult, status: number, what: string): CallResult {
  if (reply.status !== status) throw new Error(`${what}: expected ${status}, got ${reply.status} ${reply.text}`);
  return reply;
}

/** A reply without its read time, which differs between two calls. */
function withoutAsOf(body: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(body).filter(([key]) => key !== "as_of"));
}

describe("monitoring reads over MCP (AC8)", () => {
  let h: Harness;
  let a: Actors;
  let bob: Actors;
  let taskId: string;
  let runId: string;
  let otherRunId: string;

  beforeAll(async () => {
    h = await createHarness();
    a = await actors(h, "alice");
    bob = await actors(h, "bob");
    ({ taskId, runId } = await startTask(h, a.user.token, "quick"));
    const work = await claimStep(h, a.worker.token, "only.synthesis");
    must(await complete(h, a.worker.token, work.attempt_id, { outcome: "NEEDS_HUMAN", result_md: "1. Which database?" }), 200, "ask");
    otherRunId = (await startTask(h, a.user.token, "quick")).runId;
    await claimStep(h, a.worker.token, "only.synthesis");
    await startTask(h, a.user.token, "simple");
  });
  afterAll(async () => {
    await h.close();
  });

  it("lists the three tools", async () => {
    const tools = await rpc(h, a.user.token, "tools/list", {});
    const names: string[] = tools.message.result.tools.map((tool: { name: string }) => tool.name);
    expect(names).toEqual(expect.arrayContaining(["search_runs", "list_questions", "list_workers"]));
  });

  it("search_runs returns the REST body for the same filters and pages with the same cursor", async () => {
    const rest = must(await h.call("GET", "/runs?status=RUNNING,WAITING_FOR_HITL&latest_only=true&limit=2", { token: a.user.token }), 200, "rest");
    const tool = await callTool(h, a.user.token, "search_runs", { status: "RUNNING,WAITING_FOR_HITL", latest_only: true, limit: 2 });
    expect(tool.isError).toBe(false);
    expect(withoutAsOf(tool.body)).toEqual(withoutAsOf(rest.body));
    expect(tool.body.runs).toHaveLength(2);
    const next = await callTool(h, a.user.token, "search_runs", {
      status: "RUNNING,WAITING_FOR_HITL",
      latest_only: true,
      limit: 2,
      cursor: tool.body.next_cursor,
    });
    const restNext = must(
      await h.call("GET", `/runs?status=RUNNING,WAITING_FOR_HITL&latest_only=true&limit=2&cursor=${encodeURIComponent(rest.body.next_cursor)}`, {
        token: a.user.token,
      }),
      200,
      "rest next",
    );
    expect(withoutAsOf(next.body)).toEqual(withoutAsOf(restNext.body));
    expect(next.body.runs.map((run: { run_id: string }) => run.run_id)).toEqual([runId]);
  });

  it("list_questions returns the REST body, with the run's watermark when it names a run", async () => {
    for (const args of [{ task_id: taskId }, { task_id: taskId, run_id: runId, limit: 1 }]) {
      const query = "run_id" in args ? `?run_id=${args.run_id}&limit=1` : "";
      const rest = must(await h.call("GET", `/tasks/${taskId}/questions${query}`, { token: a.user.token }), 200, "rest");
      const tool = await callTool(h, a.user.token, "list_questions", args);
      expect(tool.isError).toBe(false);
      expect(tool.body).toEqual(rest.body);
    }
  });

  it("list_workers returns the REST body", async () => {
    const rest = must(await h.call("GET", "/workers", { token: a.user.token }), 200, "rest");
    const tool = await callTool(h, a.user.token, "list_workers", {});
    expect(tool.isError).toBe(false);
    expect(withoutAsOf(tool.body)).toEqual(withoutAsOf(rest.body));
    expect(tool.body.workers[0].running_attempt_count).toBe(1);
  });

  it("answers INVALID_REQUEST to inputs the contract rejects and NOT_FOUND to ids the caller does not own", async () => {
    const invalid: Array<[string, Record<string, unknown>]> = [
      ["search_runs", { status: "FOO" }],
      ["search_runs", { status: "RUNNING,TODO" }],
      ["search_runs", { cursor: "garbage" }],
      ["list_questions", { task_id: taskId, cursor: "garbage" }],
    ];
    for (const [name, args] of invalid) {
      const result = await callTool(h, a.user.token, name, args);
      expect({ name, args, isError: result.isError, code: result.body.error?.code }).toEqual({ name, args, isError: true, code: "INVALID_REQUEST" });
    }
    const missing: Array<[string, Record<string, unknown>]> = [
      ["list_questions", { task_id: taskId, run_id: otherRunId }],
      ["list_questions", { task_id: "00000000-0000-4000-8000-000000000000" }],
    ];
    for (const [name, args] of missing) {
      const result = await callTool(h, a.user.token, name, args);
      expect({ name, args, code: result.body.error?.code }).toEqual({ name, args, code: "NOT_FOUND" });
    }
    const foreign = await callTool(h, bob.user.token, "list_questions", { task_id: taskId });
    expect(foreign.body.error?.code).toBe("NOT_FOUND");
    const bobRuns = await callTool(h, bob.user.token, "search_runs", {});
    expect(bobRuns.body.runs).toEqual([]);
  });
});
