// MCP parity of the API 3.4 monitoring reads (A4, docs/mcp.md): search_runs, list_questions and list_workers take the
// REST inputs under the same names and return the REST bodies and error codes.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { actors, claimStep, complete, startTask, type Actors } from "../helpers/flow.ts";
import { createHarness, type Harness } from "../helpers/harness.ts";
import { callTool, rpc } from "../helpers/mcp.ts";
import { must } from "../helpers/monitoring.ts";

const UUID = { type: "string", format: "uuid" };
const CURSOR = { type: "string", maxLength: 200 };
const DATE_TIME = { type: "string", format: "date-time" };
const LIMIT = { type: "integer", minimum: 1, maximum: 100 };

/** The input schemas the three tools advertise (docs/mcp.md); validation must not change them. */
const ADVERTISED: Record<string, unknown> = {
  search_runs: {
    type: "object",
    additionalProperties: false,
    properties: {
      status: { type: "string" },
      workflow: { type: "string", pattern: "^[a-z][a-z0-9-]{0,31}$" },
      workflow_version: { type: "string", pattern: "^v(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)$" },
      started_after: DATE_TIME,
      started_before: DATE_TIME,
      latest_only: { type: "boolean" },
      status_changed_after: DATE_TIME,
      limit: LIMIT,
      cursor: CURSOR,
    },
    required: [],
  },
  list_questions: {
    type: "object",
    additionalProperties: false,
    properties: { task_id: UUID, run_id: UUID, limit: LIMIT, cursor: CURSOR },
    required: ["task_id"],
  },
  list_workers: { type: "object", additionalProperties: false, properties: {}, required: [] },
};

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

  it("advertises the documented input schemas", async () => {
    const tools = await rpc(h, a.user.token, "tools/list", {});
    const advertised = Object.fromEntries(
      tools.message.result.tools
        .filter((tool: { name: string }) => tool.name in ADVERTISED)
        .map((tool: { name: string; inputSchema: unknown }) => [tool.name, tool.inputSchema]),
    );
    expect(advertised).toEqual(ADVERTISED);
  });

  it("answers a structured INVALID_REQUEST to arguments the advertised schema rejects", async () => {
    const rejected: Array<[string, Record<string, unknown>]> = [
      ["search_runs", { limit: "5" }],
      ["search_runs", { limit: 0 }],
      ["search_runs", { limit: 101 }],
      ["search_runs", { limit: 1.5 }],
      ["search_runs", { latest_only: "true" }],
      ["search_runs", { status: 7 }],
      ["search_runs", { workflow: "Quick" }],
      ["search_runs", { workflow_version: "1.0.0" }],
      ["search_runs", { started_after: "yesterday" }],
      ["search_runs", { cursor: "a".repeat(201) }],
      ["search_runs", { colour: "red" }],
      ["list_questions", {}],
      ["list_questions", { run_id: runId }],
      ["list_questions", { task_id: "nope" }],
      ["list_questions", { task_id: 7 }],
      ["list_questions", { task_id: taskId, limit: 0 }],
      ["list_questions", { task_id: taskId, run_id: "nope" }],
      ["list_questions", { task_id: taskId, extra: true }],
      ["list_workers", { verbose: true }],
    ];
    for (const [name, args] of rejected) {
      const result = await callTool(h, a.user.token, name, args);
      expect({ name, args, isError: result.isError, code: result.body.error?.code }).toEqual({ name, args, isError: true, code: "INVALID_REQUEST" });
    }
  });

  it("leaves the SDK's own validation of the other tools as it was", async () => {
    const result = await callTool(h, a.user.token, "get_run", { run_id: 7 });
    expect(result.isError).toBe(true);
    expect(result.body.error).toBeUndefined();
    expect(typeof result.body.text).toBe("string");
  });

  it("answers INVALID_REQUEST to inputs the contract rejects and NOT_FOUND to ids the caller does not own", async () => {
    const invalid: Array<[string, Record<string, unknown>]> = [
      ["search_runs", { status: "FOO" }],
      ["search_runs", { status: "RUNNING,TODO" }],
      ["search_runs", { cursor: "garbage" }],
      ["search_runs", { started_after: "0000-01-01T00:00:00Z" }],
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
