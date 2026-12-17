// Regression tests for defects found in review: node cycles, lock-free input reads, reserved declared step ids.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { versionFilePaths, decodeWorkflowIndex, workflowHash } from "../../src/domain/workflow.ts";
import { parse } from "yaml";
import { actors, claimStep, complete, createTask, done, runDetail, startTask, stepStatuses } from "../helpers/flow.ts";
import { FIXTURE_SITE, fixtureHash } from "../helpers/fixtures.ts";
import { createHarness, type Harness } from "../helpers/harness.ts";

const TIMEOUT = Symbol("timeout");

async function within<T>(ms: number, work: Promise<T>): Promise<T | typeof TIMEOUT> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<typeof TIMEOUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMEOUT), ms);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

describe("review regressions", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => {
    await h.close();
  });

  it("rejects a dependency cycle among new plan nodes with 400 and keeps the attempt RUNNING", async () => {
    const a = await actors(h, "cycle");
    const { runId } = await startTask(h, a.user.token);
    const plan = await claimStep(h, a.worker.token, "intake.plan");
    const cyclic = await complete(h, a.worker.token, plan.attempt_id, {
      outcome: "DONE",
      nodes: [
        { id: "a", content: "a", depends_on: ["b"] },
        { id: "b", content: "b", depends_on: ["a"] },
      ],
    });
    expect(cyclic.status).toBe(400);
    expect(cyclic.body.error.code).toBe("INVALID_REQUEST");
    const self = await complete(h, a.worker.token, plan.attempt_id, { outcome: "DONE", nodes: [{ id: "a", content: "a", depends_on: ["a"] }] });
    expect(self.status).toBe(400);
    const detail = await runDetail(h, a.user.token, runId);
    expect(detail.attempts[0]).toMatchObject({ attempt_id: plan.attempt_id, status: "RUNNING" });
    expect(Object.keys(stepStatuses(detail))).toEqual(["intake.plan", "intake.check", "intake.synthesis"]);
    expect((await h.call("POST", `/attempts/${plan.attempt_id}/heartbeat`, { token: a.worker.token })).status).toBe(200);
    await done(h, a.worker.token, plan.attempt_id, {
      nodes: [
        { id: "a", content: "a" },
        { id: "b", content: "b", depends_on: ["a"] },
      ],
    });
  });

  it("rejects a replan whose new nodes form a cycle", async () => {
    const a = await actors(h, "replan-cycle");
    await startTask(h, a.user.token);
    const plan = await claimStep(h, a.worker.token, "intake.plan");
    await done(h, a.worker.token, plan.attempt_id, { nodes: [] });
    const check = await claimStep(h, a.worker.token, "intake.check");
    await done(h, a.worker.token, check.attempt_id);
    const synthesis = await claimStep(h, a.worker.token, "intake.synthesis");
    const cyclic = await complete(h, a.worker.token, synthesis.attempt_id, {
      outcome: "DONE",
      nodes: [
        { id: "x", content: "x", depends_on: ["z", "check"] },
        { id: "y", content: "y", depends_on: ["x"] },
        { id: "z", content: "z", depends_on: ["y"] },
      ],
    });
    expect(cyclic.status).toBe(400);
  });

  it("serves inputs without waiting on the run lock and expires a lapsed lease", async () => {
    const a = await actors(h, "reader");
    const { runId } = await startTask(h, a.user.token, "quick");
    const work = await claimStep(h, a.worker.token, "only.synthesis");
    const read = await h.db.sql.begin(async (tx) => {
      await tx`select 1 from runs where run_id = ${runId} for update`;
      return within(3_000, h.call("GET", `/attempts/${work.attempt_id}/inputs?ref=task`, { token: a.worker.token }));
    });
    expect(read).not.toBe(TIMEOUT);
    expect(read === TIMEOUT ? null : read.text).toBe("# Build the thing\n\nDetails.");

    await h.expireLease(work.attempt_id);
    const lapsed = await h.call("GET", `/attempts/${work.attempt_id}/inputs?ref=task`, { token: a.worker.token });
    expect(lapsed.status).toBe(409);
    expect(lapsed.body.error.code).toBe("LEASE_LOST");
    const detail = await runDetail(h, a.user.token, runId);
    expect(detail.attempts[0].status).toBe("LEASE_LOST");
    const again = await h.call("GET", `/attempts/${work.attempt_id}/inputs?ref=task`, { token: a.worker.token });
    expect(again.status).toBe(409);
  });

  it("refuses workflows with reserved declared step ids, declared cycles, writes_code or an unknown session with 503", async () => {
    // A fresh database: the version must not be cached yet.
    const fresh = await createHarness();
    const a = await actors(fresh, "reserved");
    const base = join(FIXTURE_SITE, "quick", "v1.0.0");
    const original = readFileSync(join(FIXTURE_SITE, "versions.lock"), "utf8");
    const variants: Array<[string, number]> = [
      ["      - id: synthesis-1\n        type: task\n        instruction: steps/only-synthesis.md\n", 503],
      ["      - id: lock\n        type: task\n        instruction: steps/only-synthesis.md\n", 503],
      [
        "      - id: p\n        type: task\n        depends_on: [q]\n        instruction: steps/only-synthesis.md\n" +
          "      - id: q\n        type: task\n        depends_on: [p]\n        instruction: steps/only-synthesis.md\n",
        503,
      ],
      // API 3.0 (NG6): `writes_code` is no longer a key of index.yaml.
      ["      - id: edit\n        type: task\n        writes_code: true\n        instruction: steps/only-synthesis.md\n", 503],
      // API 3.2: `session` is continue or fresh.
      ["      - id: edit\n        type: task\n        session: later\n        instruction: steps/only-synthesis.md\n", 503],
      // Control: a valid extra step with the same recomputed lock loads, so the 503s above come from the rules.
      ["      - id: extra\n        type: task\n        session: fresh\n        instruction: steps/only-synthesis.md\n", 201],
    ];
    try {
      for (const [extra, expected] of variants) {
        const indexText = `${readFileSync(join(base, "index.yaml"), "utf8")}${extra}`;
        const parsed: unknown = parse(indexText);
        const paths = versionFilePaths(decodeWorkflowIndexLoose(parsed));
        const hash = workflowHash(paths.map((path) => ({ path, content: path === "index.yaml" ? Buffer.from(indexText) : readFileSync(join(base, path)) })));
        fresh.site.overrides.set("quick/v1.0.0/index.yaml", indexText);
        fresh.site.overrides.set("versions.lock", original.replace(fixtureHash("quick", "v1.0.0"), hash));
        const taskId = await createTask(fresh, a.user.token, "quick");
        const started = await fresh.call("POST", `/tasks/${taskId}/start`, { token: a.user.token });
        expect(started.status).toBe(expected);
        expect(started.body.error?.code).toBe(expected === 503 ? "WORKFLOWS_UNAVAILABLE" : undefined);
      }
    } finally {
      await fresh.close();
    }
  });
});

/** The version file set without the server's rules (the test builds deliberately invalid indexes). */
function decodeWorkflowIndexLoose(parsed: unknown): ReturnType<typeof decodeWorkflowIndex> {
  const root = parsed as { stages: Array<{ id: string; instruction: string; steps: Array<{ id: string; instruction: string }> }> };
  return {
    actions: [],
    stages: root.stages.map((stage) => ({
      id: stage.id,
      instruction: stage.instruction,
      steps: stage.steps.map((step) => ({ id: step.id, type: "task", instruction: step.instruction, depends_on: [], actions: [] })),
    })),
  };
}
