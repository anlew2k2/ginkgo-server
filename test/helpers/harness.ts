// End-to-end harness: fresh database, the fixture workflow site, the app's fetch handler, and contract-checked calls.
import { randomBytes } from "node:crypto";
import { createApp, type App } from "../../src/app.ts";
import { createWorkflowCatalog } from "../../src/handlers/workflowCatalog.ts";
import { sha256Hex } from "../../src/lib/hash.ts";
import type { DbRow } from "../../src/repositories/db.ts";
import { assertContract } from "./contract.ts";
import { createTestDatabase, type TestDatabase } from "./db.ts";
import { serveFixtureSite, type StaticSite } from "./fixtures.ts";

export interface CallResult {
  status: number;
  // Tests read response fields freely; the contract check has already validated the shape.
  body: any;
  text: string;
}

export interface CallOptions {
  token?: string;
  body?: unknown;
  rawBody?: string;
  headers?: Record<string, string>;
  workerVersion?: string | null;
}

export interface Harness {
  db: TestDatabase;
  site: StaticSite;
  app: App;
  background: Promise<void>[];
  call(method: string, path: string, options?: CallOptions): Promise<CallResult>;
  createUser(name?: string): Promise<{ userId: string; token: string }>;
  createWorker(userId: string, name?: string): Promise<{ workerId: string; token: string }>;
  /** Moves the lease of an attempt into the past. */
  expireLease(attemptId: string): Promise<void>;
  close(): Promise<void>;
}

export interface HarnessOptions {
  allowedOrigins?: string[];
  /** Registry cache TTL of the workflow catalog and its clock. */
  registryTtlMs?: number;
  now?: () => number;
}

export async function createHarness(options?: HarnessOptions): Promise<Harness> {
  const db = await createTestDatabase();
  const site = await serveFixtureSite();
  const background: Promise<void>[] = [];
  const app = createApp({
    config: {
      databaseUrl: db.url,
      workflowsUrl: site.url,
      workflowsPublicUrl: site.url,
      serverCommit: "test-commit",
      mcpAllowedOrigins: options?.allowedOrigins ?? [],
    },
    sql: db.sql,
    catalog: createWorkflowCatalog({ baseUrl: site.url, ttlMs: options?.registryTtlMs, now: options?.now }),
    background: (work) => {
      background.push(work);
    },
  });

  async function call(method: string, path: string, callOptions: CallOptions = {}): Promise<CallResult> {
    const headers: Record<string, string> = { ...callOptions.headers };
    if (callOptions.token !== undefined) headers["authorization"] = `Bearer ${callOptions.token}`;
    if (callOptions.token?.startsWith("gk_w_") && callOptions.workerVersion !== null) {
      headers["x-worker-version"] = callOptions.workerVersion ?? "0.1.0-test";
    }
    let body: string | undefined;
    if (callOptions.rawBody !== undefined) body = callOptions.rawBody;
    else if (callOptions.body !== undefined) body = JSON.stringify(callOptions.body);
    if (body !== undefined) headers["content-type"] = "application/json";
    const response = await app.fetch(new Request(`http://server.test/api/v1${path}`, { method, headers, body }));
    const text = await response.text();
    const contentType = response.headers.get("content-type") ?? "";
    const parsed: unknown = contentType.startsWith("application/json") ? JSON.parse(text) : text;
    assertContract(method, path.split("?")[0] ?? path, response.status, response.status === 204 ? null : parsed);
    return { status: response.status, body: parsed, text };
  }

  async function createUser(name = "user"): Promise<{ userId: string; token: string }> {
    const token = `gk_u_${randomBytes(24).toString("hex")}`;
    const rows = await db.sql<DbRow[]>`insert into users (name, token_hash) values (${name}, ${sha256Hex(token)}) returning user_id`;
    return { userId: String(rows[0]?.["user_id"]), token };
  }

  async function createWorker(userId: string, name = "worker"): Promise<{ workerId: string; token: string }> {
    const token = `gk_w_${randomBytes(24).toString("hex")}`;
    const rows = await db.sql<DbRow[]>`insert into workers (user_id, name, token_hash) values (${userId}, ${name}, ${sha256Hex(token)})
      returning worker_id`;
    return { workerId: String(rows[0]?.["worker_id"]), token };
  }

  async function expireLease(attemptId: string): Promise<void> {
    await db.sql`update attempts set lease_expires_at = clock_timestamp() - interval '1 second' where attempt_id = ${attemptId}`;
  }

  return {
    db,
    site,
    app,
    background,
    call,
    createUser,
    createWorker,
    expireLease,
    close: async () => {
      await Promise.allSettled(background);
      await app.close();
      await site.close();
      await db.drop();
    },
  };
}
