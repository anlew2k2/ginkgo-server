import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseVersionsLock } from "../../src/domain/workflow.ts";
import { actors, claim, createTask, type Actors } from "../helpers/flow.ts";
import { FIXTURE_SITE, fixtureHash } from "../helpers/fixtures.ts";
import { createHarness, type Harness } from "../helpers/harness.ts";

const QUICK_V1 = fixtureHash("quick", "v1.0.0");

describe("fixture workflow site", () => {
  it("has a versions.lock that matches the file-set hashes", () => {
    const locks = parseVersionsLock(readFileSync(join(FIXTURE_SITE, "versions.lock"), "utf8"));
    for (const [key, hash] of locks) {
      const [slug = "", version = ""] = key.split("/");
      expect(fixtureHash(slug, version)).toBe(hash);
    }
    expect(locks.size).toBe(4);
  });
});

describe("workflow loading", () => {
  let clock = 1_000_000;
  let h: Harness;
  let a: Actors;
  beforeAll(async () => {
    h = await createHarness({ registryTtlMs: 60_000, now: () => clock });
    a = await actors(h, "wf");
  });
  afterAll(async () => {
    await h.close();
  });

  it("lists workflows with the first README paragraph and caches versions", async () => {
    const listed = await h.call("GET", "/workflows", { token: a.user.token });
    expect(listed.body.workflows).toEqual([
      { slug: "simple", description: "A three-stage test workflow: intake, build and deliver.", current: "v1.0.0" },
      { slug: "quick", description: "One stage with only a synthesis.", current: "v1.0.0" },
    ]);
    const rows = await h.db.sql`select slug, version, hash from workflow_versions order by slug`;
    expect(rows.map((row) => `${String(row["slug"])}/${String(row["version"])} ${String(row["hash"])}`)).toEqual([
      `quick/v1.0.0 ${QUICK_V1}`,
      `simple/v1.0.0 ${fixtureHash("simple", "v1.0.0")}`,
    ]);
    const fetchedBefore = h.site.requests.length;
    await h.call("GET", "/workflows", { token: a.user.token });
    expect(h.site.requests.length).toBe(fetchedBefore);
  });

  it("refreshes the registry after the TTL, keeps the stale copy on failure and pins runs", async () => {
    const pinnedTask = await createTask(h, a.user.token, "quick");
    const pinned = await h.call("POST", `/tasks/${pinnedTask}/start`, { token: a.user.token });
    expect(pinned.body).toMatchObject({ workflow_version: "v1.0.0", workflow_hash: QUICK_V1 });

    h.site.overrides.set("index.yaml", "workflows:\n  - {slug: simple, current: v1.0.0}\n  - {slug: quick, current: v1.1.0}\n");
    clock += 30_000;
    expect((await h.call("GET", "/workflows", { token: a.user.token })).body.workflows[1].current).toBe("v1.0.0");
    clock += 31_000;
    expect((await h.call("GET", "/workflows", { token: a.user.token })).body.workflows[1]).toEqual({
      slug: "quick",
      description: "One stage, version 1.1.",
      current: "v1.1.0",
    });
    h.site.overrides.set("index.yaml", null);
    clock += 61_000;
    expect((await h.call("GET", "/workflows", { token: a.user.token })).body.workflows[1].current).toBe("v1.1.0");

    const taskId = await createTask(h, a.user.token, "quick");
    const started = await h.call("POST", `/tasks/${taskId}/start`, { token: a.user.token });
    expect(started.body).toMatchObject({ workflow_slug: "quick", workflow_version: "v1.1.0", workflow_hash: fixtureHash("quick", "v1.1.0") });
    const first = await claim(h, a.worker.token);
    expect(first.run).toMatchObject({ run_id: pinned.body.run_id, workflow_version: "v1.0.0", workflow_hash: QUICK_V1 });
    h.site.overrides.delete("index.yaml");
  });
});

describe("workflow verification failures", () => {
  let h: Harness;
  let a: Actors;
  beforeAll(async () => {
    h = await createHarness();
    a = await actors(h, "verify");
  });
  afterAll(async () => {
    await h.close();
  });

  it("refuses a version whose hash differs from versions.lock with 503 and stores nothing", async () => {
    const taskId = await createTask(h, a.user.token, "quick");
    const lock = readFileSync(join(FIXTURE_SITE, "versions.lock"), "utf8");
    h.site.overrides.set("versions.lock", lock.replace(QUICK_V1, `sha256:${"0".repeat(64)}`));
    const mismatch = await h.call("POST", `/tasks/${taskId}/start`, { token: a.user.token });
    expect(mismatch.status).toBe(503);
    expect(mismatch.body.error.code).toBe("WORKFLOWS_UNAVAILABLE");
    expect((await h.call("GET", "/workflows", { token: a.user.token })).status).toBe(503);
    expect(await h.db.sql`select 1 from workflow_versions where slug = 'quick'`).toHaveLength(0);
    expect((await h.call("GET", `/tasks/${taskId}`, { token: a.user.token })).body.status).toBe("TODO");

    h.site.overrides.delete("versions.lock");
    h.site.overrides.set("quick/v1.0.0/steps/only-synthesis.md", null);
    expect((await h.call("POST", `/tasks/${taskId}/start`, { token: a.user.token })).status).toBe(503);
    h.site.overrides.set("quick/v1.0.0/steps/only-synthesis.md", "tampered\n");
    expect((await h.call("POST", `/tasks/${taskId}/start`, { token: a.user.token })).status).toBe(503);

    h.site.overrides.clear();
    const started = await h.call("POST", `/tasks/${taskId}/start`, { token: a.user.token });
    expect(started.status).toBe(201);
    h.site.overrides.set("quick/v1.0.0/steps/only-synthesis.md", null);
    const second = await createTask(h, a.user.token, "quick");
    expect((await h.call("POST", `/tasks/${second}/start`, { token: a.user.token })).status).toBe(201);
    h.site.overrides.clear();
  });

  it("answers 503 when the registry was never readable", async () => {
    const cold = await createHarness();
    try {
      const user = await cold.createUser("cold");
      cold.site.overrides.set("index.yaml", null);
      const created = await cold.call("POST", "/tasks", { token: user.token, body: { content: "x", workflow: "quick" } });
      expect(created.status).toBe(503);
      expect(created.body.error.code).toBe("WORKFLOWS_UNAVAILABLE");
    } finally {
      await cold.close();
    }
  });
});
