// MCP parity of the drill-down reads (A4, protocol §14): for malformed and unknown arguments the five tools answer
// the same Error body as their REST operations, while tools/list still advertises the contract's constraints.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { actors, claimStep, startTask, type Actors } from "../helpers/flow.ts";
import { createHarness, type Harness } from "../helpers/harness.ts";
import { callTool, rpc } from "../helpers/mcp.ts";

describe("drill-down MCP tools answer the REST Error bodies", () => {
  let h: Harness;
  let a: Actors;
  let runId: string;
  let attemptId: string;

  beforeAll(async () => {
    h = await createHarness();
    a = await actors(h, "parity");
    ({ runId } = await startTask(h, a.user.token, "quick"));
    attemptId = (await claimStep(h, a.worker.token, "only.synthesis")).attempt_id;
  });
  afterAll(async () => {
    await h.close();
  });

  type Case = [label: string, path: string, tool: string, args: () => Record<string, unknown>, status: number, code: string];
  const missing = "00000000-0000-4000-8000-000000000000";
  const cases: Case[] = [
    ["timeline limit 0", "/runs/RUN/timeline?limit=0", "get_run_timeline", () => ({ run_id: runId, limit: 0 }), 400, "INVALID_REQUEST"],
    ["timeline limit 2001", "/runs/RUN/timeline?limit=2001", "get_run_timeline", () => ({ run_id: runId, limit: 2001 }), 400, "INVALID_REQUEST"],
    ["timeline limit 1.5", "/runs/RUN/timeline?limit=1.5", "get_run_timeline", () => ({ run_id: runId, limit: 1.5 }), 400, "INVALID_REQUEST"],
    ["timeline limit -1", "/runs/RUN/timeline?limit=-1", "get_run_timeline", () => ({ run_id: runId, limit: -1 }), 400, "INVALID_REQUEST"],
    ["timeline limit 10000", "/runs/RUN/timeline?limit=10000", "get_run_timeline", () => ({ run_id: runId, limit: 10000 }), 400, "INVALID_REQUEST"],
    ["timeline malformed cursor", "/runs/RUN/timeline?after=t01.e0", "get_run_timeline", () => ({ run_id: runId, after: "t01.e0" }), 400, "INVALID_REQUEST"],
    ["timeline malformed run id", "/runs/not-a-uuid/timeline", "get_run_timeline", () => ({ run_id: "not-a-uuid" }), 404, "NOT_FOUND"],
    ["timeline unknown run", `/runs/${missing}/timeline`, "get_run_timeline", () => ({ run_id: missing }), 404, "NOT_FOUND"],
    ["malformed stage", "/runs/RUN/stages/Only/result", "get_stage_result", () => ({ run_id: runId, stage_id: "Only" }), 404, "NOT_FOUND"],
    ["stage with a dot", "/runs/RUN/stages/only.x/result", "get_stage_result", () => ({ run_id: runId, stage_id: "only.x" }), 404, "NOT_FOUND"],
    ["unknown stage", "/runs/RUN/stages/nope/result", "get_stage_result", () => ({ run_id: runId, stage_id: "nope" }), 404, "NOT_FOUND"],
    ["malformed step", "/runs/RUN/steps/Only.synthesis", "get_step", () => ({ run_id: runId, step_id: "Only.synthesis" }), 404, "NOT_FOUND"],
    ["step without stage", "/runs/RUN/steps/only", "get_step", () => ({ run_id: runId, step_id: "only" }), 404, "NOT_FOUND"],
    ["unknown step", "/runs/RUN/steps/only.nope", "get_step", () => ({ run_id: runId, step_id: "only.nope" }), 404, "NOT_FOUND"],
    ["malformed attempt id", "/attempts/not-a-uuid", "get_attempt", () => ({ attempt_id: "not-a-uuid" }), 400, "INVALID_REQUEST"],
    ["unknown attempt", `/attempts/${missing}`, "get_attempt", () => ({ attempt_id: missing }), 404, "NOT_FOUND"],
    ["version without v", "/workflows/quick/versions/1.0.0", "get_workflow_version", () => ({ slug: "quick", version: "1.0.0" }), 400, "INVALID_REQUEST"],
    ["malformed slug", "/workflows/Quick/versions/v1.0.0", "get_workflow_version", () => ({ slug: "Quick", version: "v1.0.0" }), 400, "INVALID_REQUEST"],
    ["uncached version", "/workflows/quick/versions/v9.9.9", "get_workflow_version", () => ({ slug: "quick", version: "v9.9.9" }), 404, "NOT_FOUND"],
  ];

  for (const [label, path, tool, args, status, code] of cases) {
    it(`${label}: ${tool} answers the REST ${status} ${code} body`, async () => {
      const rest = await h.call("GET", path.replace("RUN", runId), { token: a.user.token });
      expect({ status: rest.status, code: rest.body.error?.code }).toEqual({ status, code });
      const mcp = await callTool(h, a.user.token, tool, args());
      expect(mcp).toEqual({ isError: true, body: rest.body });
    });
  }

  it("a foreign attempt answers the same 404 body over REST and MCP", async () => {
    const bob = await actors(h, "parity-bob");
    const rest = await h.call("GET", `/attempts/${attemptId}`, { token: bob.user.token });
    expect(rest.status).toBe(404);
    expect(await callTool(h, bob.user.token, "get_attempt", { attempt_id: attemptId })).toEqual({ isError: true, body: rest.body });
  });

  it("answers INVALID_REQUEST for missing, mistyped or unknown arguments, which REST paths cannot express", async () => {
    for (const [tool, args] of [
      ["get_step", { run_id: runId }],
      ["get_attempt", { attempt_id: 7 }],
      ["get_stage_result", { run_id: runId, stage_id: "only", extra: true }],
      ["get_run_timeline", { run_id: runId, limit: "10" }],
      ["get_workflow_version", { slug: "quick" }],
      // Names every object inherits are still unknown arguments.
      ["get_run_timeline", { run_id: runId, toString: "x" }],
      ["get_stage_result", { run_id: runId, stage_id: "only", constructor: "x" }],
      ["get_attempt", { attempt_id: attemptId, hasOwnProperty: "x" }],
    ] as const) {
      const result = await callTool(h, a.user.token, tool, args);
      expect({ tool, isError: result.isError, code: result.body.error?.code }).toEqual({ tool, isError: true, code: "INVALID_REQUEST" });
    }
  });

  it("still advertises the contract's constraints in tools/list", async () => {
    const listed = await rpc(h, a.user.token, "tools/list", {});
    const schemas = Object.fromEntries(
      listed.message.result.tools.map((tool: { name: string; inputSchema: Record<string, unknown> }) => [tool.name, tool.inputSchema]),
    );
    expect(schemas["get_run_timeline"]).toMatchObject({
      type: "object",
      required: ["run_id"],
      additionalProperties: false,
      properties: {
        run_id: { type: "string", format: "uuid" },
        after: { type: "string", pattern: "^t(0|[1-9][0-9]{0,18})\\.e(0|[1-9][0-9]{0,18})$" },
        limit: { type: "integer", minimum: 1, maximum: 2000 },
      },
    });
    expect(schemas["get_stage_result"]).toMatchObject({ required: ["run_id", "stage_id"], properties: { stage_id: { pattern: "^[a-z][a-z0-9-]{0,31}$" } } });
    expect(schemas["get_step"]).toMatchObject({ properties: { step_id: { pattern: "^[a-z][a-z0-9-]{0,31}\\.[a-z][a-z0-9.-]{0,127}$" } } });
    expect(schemas["get_attempt"]).toMatchObject({ required: ["attempt_id"], properties: { attempt_id: { type: "string", format: "uuid" } } });
    expect(schemas["get_workflow_version"]).toMatchObject({
      properties: { slug: { pattern: "^[a-z][a-z0-9-]{0,31}$" }, version: { pattern: "^v(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)$" } },
    });
  });

  it("keeps the SDK's protocol validation and the other tools' behaviour", async () => {
    const notAnObject = await rpc(h, a.user.token, "tools/call", { name: "get_step", arguments: "only.synthesis" });
    expect(notAnObject.message.error).toBeDefined();
    // get_run still validates its arguments with the SDK, which answers plain text.
    const other = await callTool(h, a.user.token, "get_run", { run_id: "not-a-uuid" });
    expect(other.isError).toBe(true);
    expect(other.body.error).toBeUndefined();
    expect(other.body.text).toContain("Input validation error");
  });
});
