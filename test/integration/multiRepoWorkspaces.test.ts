import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  actors,
  API_REPO,
  claimStep,
  complete,
  createTask,
  done,
  recordIntent,
  REPO,
  runDetail,
  SHA,
  stepOf,
  TWO_REPOS,
  WEB_REPO,
  WORKSPACES,
} from "../helpers/flow.ts";
import { createHarness, type Harness } from "../helpers/harness.ts";

const [API, WEB] = TWO_REPOS;
const DONE_BODY = { outcome: "DONE", result_md: "ok" };

describe("multi-repository workspaces (MR1–MR4)", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
    // `coder` declares a code-writing step (H6); it is served but not listed by default.
    h.site.overrides.set(
      "index.yaml",
      "workflows:\n  - {slug: simple, current: v1.0.0}\n  - {slug: quick, current: v1.0.0}\n  - {slug: coder, current: v1.0.0}\n",
    );
  });
  afterAll(async () => {
    await h.close();
  });

  async function start(token: string, workflow: string): Promise<{ taskId: string; runId: string }> {
    const taskId = await createTask(h, token, workflow);
    const started = await h.call("POST", `/tasks/${taskId}/start`, { token });
    expect(started.status).toBe(201);
    return { taskId, runId: started.body.run_id as string };
  }

  it("sets a two-repository set via intent and completion, validating set and node rules", async () => {
    const a = await actors(h, "sets");
    const w = a.worker.token;
    const { taskId, runId } = await start(a.user.token, "simple");

    const plan = await claimStep(h, w, "intake.plan");
    const early = await complete(h, w, plan.attempt_id, { ...DONE_BODY, nodes: [{ id: "edit", content: "x", writes_code: true, repository: API_REPO }] });
    expect(early.status).toBe(400);
    const stray = await complete(h, w, plan.attempt_id, { ...DONE_BODY, nodes: [{ id: "read", content: "x", repository: API_REPO }] });
    expect(stray.status).toBe(400);
    await done(h, w, plan.attempt_id, { nodes: [] });
    await done(h, w, (await claimStep(h, w, "intake.check")).attempt_id);

    const synthesis = await claimStep(h, w, "intake.synthesis");
    const id = synthesis.attempt_id;
    expect((await recordIntent(h, w, id, [API, API])).status).toBe(400);
    expect((await recordIntent(h, w, id, [API, { ...WEB, integration_branch: "feature/other" }])).status).toBe(400);
    expect(
      (
        await recordIntent(
          h,
          w,
          id,
          TWO_REPOS.map((entry) => ({ ...entry, integration_branch: "ginkgo/x" })),
        )
      ).status,
    ).toBe(400);
    expect((await recordIntent(h, w, id, [])).status).toBe(400);
    const first = await recordIntent(h, w, id, TWO_REPOS);
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ step_id: "intake.synthesis", workspaces: TWO_REPOS });
    expect((await recordIntent(h, w, id, TWO_REPOS)).body).toEqual(first.body);
    const reversed = await recordIntent(h, w, id, [WEB, API]);
    expect(reversed.body.workspaces).toEqual([WEB, API]);

    const stale = await complete(h, w, id, { ...DONE_BODY, stage_result: "PASS", workspaces: TWO_REPOS });
    expect(stale.status).toBe(400);
    const duplicate = await complete(h, w, id, { ...DONE_BODY, stage_result: "PASS", workspaces: [WEB, WEB] });
    expect(duplicate.status).toBe(400);
    expect((await recordIntent(h, w, id, TWO_REPOS)).status).toBe(200);
    const unknownRepo = await complete(h, w, id, {
      ...DONE_BODY,
      workspaces: TWO_REPOS,
      nodes: [{ id: "spike", content: "x", writes_code: true, repository: "git@example.com:acme/unknown.git" }],
    });
    expect(unknownRepo.status).toBe(400);
    expect((await runDetail(h, a.user.token, runId)).workspaces).toEqual([]);

    const accepted = await complete(h, w, id, {
      ...DONE_BODY,
      workspaces: TWO_REPOS,
      nodes: [{ id: "spike", content: "x", writes_code: true, repository: API_REPO }],
    });
    expect(accepted.status).toBe(200);
    const expected = TWO_REPOS.map((entry) => ({ ...entry, integration_head: entry.base_commit }));
    const detail = await runDetail(h, a.user.token, runId);
    expect(detail.workspaces).toEqual(expected);
    expect(stepOf(detail, "intake.spike")).toMatchObject({ writes_code: true, repository: API_REPO });
    expect(stepOf(detail, "intake.synthesis").repository).toBeNull();
    const runs = await h.call("GET", `/tasks/${taskId}/runs`, { token: a.user.token });
    expect(runs.body.runs[0].workspaces).toEqual(expected);

    const spike = await claimStep(h, w, "intake.spike");
    expect(spike.run).toMatchObject({ workspaces: expected, intent: null });
    expect(spike.step).toMatchObject({ repository: API_REPO, start_commit: SHA("1") });
    await done(h, w, spike.attempt_id, { git: { head_commit: SHA("1") } });
    expect(stepOf(await runDetail(h, a.user.token, runId), "intake.spike").merge_state).toBe("NONE");

    const replanned = await claimStep(h, w, "intake.synthesis-1");
    const refused = await recordIntent(h, w, replanned.attempt_id, TWO_REPOS);
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe("WORKSPACE_ALREADY_SET");
    const twice = await complete(h, w, replanned.attempt_id, { ...DONE_BODY, stage_result: "PASS", workspaces: TWO_REPOS });
    expect(twice.status).toBe(409);
    expect(twice.body.error.code).toBe("WORKSPACE_ALREADY_SET");
    const plain = await complete(h, w, replanned.attempt_id, {
      ...DONE_BODY,
      nodes: [
        { id: "web", content: "x", writes_code: true, repository: WEB_REPO },
        { id: "noted", content: "x" },
      ],
    });
    expect(plain.status).toBe(200);
    const web = await claimStep(h, w, "intake.web");
    expect(web.step).toMatchObject({ repository: WEB_REPO, start_commit: SHA("a") });
  });

  it("gives a declared code-writing step the run's only repository (H6)", async () => {
    // One user per run: personal workers only see their user's runs, so a pending merge elsewhere does not interfere.
    const a = await actors(h, "declared-one");
    const w = a.worker.token;
    const single = await start(a.user.token, "coder");
    const setup = await claimStep(h, w, "setup.synthesis");
    expect((await recordIntent(h, w, setup.attempt_id, WORKSPACES)).status).toBe(200);
    await done(h, w, setup.attempt_id, { stage_result: "PASS", workspaces: WORKSPACES });
    const edit = await claimStep(h, w, "code.edit");
    expect(edit.step).toMatchObject({ writes_code: true, repository: REPO, start_commit: SHA("1") });
    await done(h, w, edit.attempt_id, { git: { head_commit: SHA("2") } });
    expect(stepOf(await runDetail(h, a.user.token, single.runId), "code.edit")).toMatchObject({ repository: REPO, merge_state: "PENDING" });

    const b = await actors(h, "declared-two");
    const multi = await start(b.user.token, "coder");
    const setup2 = await claimStep(h, b.worker.token, "setup.synthesis");
    expect((await recordIntent(h, b.worker.token, setup2.attempt_id, TWO_REPOS)).status).toBe(200);
    await done(h, b.worker.token, setup2.attempt_id, { stage_result: "PASS", workspaces: TWO_REPOS });
    const edit2 = await claimStep(h, b.worker.token, "code.edit");
    expect(edit2.step).toMatchObject({ writes_code: true, repository: null, start_commit: null });
    const gitFailure = { outcome: "FAILED", failure: { cause: "GIT", detail: "no repository for this step" } };
    expect((await complete(h, b.worker.token, edit2.attempt_id, gitFailure)).body).toMatchObject({ step_status: "READY" });
    const retry = await claimStep(h, b.worker.token, "code.edit");
    expect(retry.step).toMatchObject({ repository: null, start_commit: null });
    await complete(h, b.worker.token, retry.attempt_id, gitFailure);
    const multiDetail = await runDetail(h, b.user.token, multi.runId);
    expect(multiDetail).toMatchObject({ status: "FAILED", reason: "STEP_ATTEMPTS_EXHAUSTED" });
    expect(stepOf(multiDetail, "code.edit").repository).toBeNull();

    const c = await actors(h, "declared-none");
    await start(c.user.token, "coder");
    const setup3 = await claimStep(h, c.worker.token, "setup.synthesis");
    await done(h, c.worker.token, setup3.attempt_id, { stage_result: "PASS" });
    const edit3 = await claimStep(h, c.worker.token, "code.edit");
    expect(edit3.run.workspaces).toEqual([]);
    expect(edit3.step).toMatchObject({ repository: null, start_commit: null });
  });
});
