import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "../helpers/harness.ts";

interface RpcResult {
  status: number;
  message: any;
}

async function rpc(h: Harness, token: string | null, method: string, params: unknown, extraHeaders: Record<string, string> = {}): Promise<RpcResult> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2025-06-18",
    ...extraHeaders,
  };
  if (token !== null) headers["authorization"] = `Bearer ${token}`;
  const response = await h.app.fetch(
    new Request("http://server.test/mcp", { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }),
  );
  const text = await response.text();
  if ((response.headers.get("content-type") ?? "").startsWith("text/event-stream")) {
    const data = text.split("\n").find((line) => line.startsWith("data:"));
    return { status: response.status, message: data === undefined ? null : JSON.parse(data.slice(5)) };
  }
  return { status: response.status, message: text.length === 0 ? null : JSON.parse(text) };
}

describe("MCP over /mcp", () => {
  let h: Harness;
  let token: string;
  beforeAll(async () => {
    h = await createHarness({ allowedOrigins: ["https://allowed.example"] });
    token = (await h.createUser("mcp")).token;
  });
  afterAll(async () => {
    await h.close();
  });

  it("initializes, lists tools and calls create_task and list_workflows", async () => {
    const init = await rpc(h, token, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "1.0.0" },
    });
    expect(init.status).toBe(200);
    expect(init.message.result.serverInfo.name).toBe("ginkgo");

    const tools = await rpc(h, token, "tools/list", {});
    const names = tools.message.result.tools.map((tool: { name: string }) => tool.name).toSorted();
    expect(names).toEqual([
      "answer_questions",
      "cancel_task",
      "create_task",
      "get_breakdown_guide",
      "get_run",
      "get_run_result",
      "get_settings",
      "get_task",
      "list_runs",
      "list_tasks",
      "list_workflows",
      "release_run",
      "start_task",
      "update_settings",
      "update_task",
    ]);
    const createTool = tools.message.result.tools.find((tool: { name: string }) => tool.name === "create_task");
    expect(createTool.description).toContain("list_workflows");
    expect(createTool.inputSchema.required).toEqual(["content", "workflow"]);

    const workflows = await rpc(h, token, "tools/call", { name: "list_workflows", arguments: {} });
    expect(workflows.message.result.structuredContent.workflows.map((w: { slug: string }) => w.slug)).toEqual(["simple", "quick"]);
    expect(JSON.parse(workflows.message.result.content[0].text)).toEqual(workflows.message.result.structuredContent);

    const created = await rpc(h, token, "tools/call", {
      name: "create_task",
      arguments: { content: "From MCP", workflow: "quick", idempotency_key: "mcp-1" },
    });
    const task = created.message.result.structuredContent;
    expect(task).toMatchObject({ content: "From MCP", workflow: "quick", status: "TODO", priority: "medium" });
    const replay = await rpc(h, token, "tools/call", {
      name: "create_task",
      arguments: { content: "From MCP", workflow: "quick", idempotency_key: "mcp-1" },
    });
    expect(replay.message.result.structuredContent.task_id).toBe(task.task_id);
    const rest = await h.call("GET", `/tasks/${task.task_id}`, { token });
    expect(rest.body.content).toBe("From MCP");

    const unknown = await rpc(h, token, "tools/call", { name: "create_task", arguments: { content: "x", workflow: "nope" } });
    expect(unknown.message.result.isError).toBe(true);
    expect(JSON.parse(unknown.message.result.content[0].text).error).toMatchObject({ code: "WORKFLOW_UNKNOWN", details: { slugs: ["simple", "quick"] } });

    const started = await rpc(h, token, "tools/call", { name: "start_task", arguments: { task_id: task.task_id } });
    expect(started.message.result.structuredContent.status).toBe("RUNNING");
    const released = await rpc(h, token, "tools/call", {
      name: "release_run",
      arguments: { run_id: started.message.result.structuredContent.run_id, reason: "from MCP" },
    });
    expect(released.message.result.structuredContent).toMatchObject({ status: "RUNNING", worker: null });
    const notFound = await rpc(h, token, "tools/call", { name: "get_run", arguments: { run_id: "00000000-0000-4000-8000-000000000000" } });
    expect(JSON.parse(notFound.message.result.content[0].text).error.code).toBe("NOT_FOUND");
  });

  it("rejects disallowed origins and missing tokens", async () => {
    const foreign = await rpc(h, token, "tools/list", {}, { origin: "https://evil.example" });
    expect(foreign.status).toBe(403);
    const allowed = await rpc(h, token, "tools/list", {}, { origin: "https://allowed.example" });
    expect(allowed.status).toBe(200);
    const anonymous = await rpc(h, null, "tools/list", {});
    expect(anonymous.status).toBe(401);
    expect(anonymous.message.error.code).toBe("UNAUTHORIZED");
    const workerToken = (await h.createWorker((await h.createUser("w")).userId)).token;
    expect((await rpc(h, workerToken, "tools/list", {})).status).toBe(401);
  });
});

describe("schema version guard", () => {
  it("answers 503 SCHEMA_MISMATCH when the database schema differs, except /meta", async () => {
    const h = await createHarness();
    try {
      const user = await h.createUser("schema");
      await h.db.sql`delete from schema_migrations`;
      await h.db.sql`insert into schema_migrations (version, name) values (99, 'fake')`;
      const workflows = await h.call("GET", "/workflows", { token: user.token });
      expect(workflows.status).toBe(503);
      expect(workflows.body.error.code).toBe("SCHEMA_MISMATCH");
      // The contract lists 503 only on some operations; the guard applies to all (reported as a contract gap).
      const tasks = await h.app.fetch(new Request("http://server.test/api/v1/tasks", { headers: { authorization: `Bearer ${user.token}` } }));
      expect(tasks.status).toBe(503);
      expect((await h.call("GET", "/meta")).status).toBe(200);
      const mcp = await rpc(h, user.token, "tools/list", {});
      expect(mcp.status).toBe(503);
    } finally {
      await h.close();
    }
  });
});
