import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  actors,
  API_REPO,
  claim,
  claimStep,
  complete,
  done,
  runDetail,
  runIntakeWithWorkspace,
  SHA,
  startTask,
  stepOf,
  stepStatuses,
  TWO_REPOS,
  WEB_REPO,
} from "../helpers/flow.ts";
import { createHarness, type Harness } from "../helpers/harness.ts";

const BRANCH = "feature/thing";

function repositoryState(repository: string, head: string, pendingMerge: unknown, pending: unknown[]): Record<string, unknown> {
  return { repository, integration_branch: BRANCH, integration_head: head, pending_merge: pendingMerge, pending };
}

describe("multi-repository merge queue and delivery (MR4–MR7)", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => {
    await h.close();
  });

  it("merges two repositories with per-repository compare-and-set, resolves and delivers both", async () => {
    const a = await actors(h, "multi");
    const w = a.worker.token;
    const { runId } = await startTask(h, a.user.token);
    await runIntakeWithWorkspace(h, w, TWO_REPOS);
    const plan = await claimStep(h, w, "build.plan");
    await done(h, w, plan.attempt_id, {
      nodes: [
        { id: "api", content: "api", writes_code: true, repository: API_REPO },
        { id: "web", content: "web", writes_code: true, repository: WEB_REPO },
        { id: "web2", content: "web2", writes_code: true, repository: WEB_REPO, depends_on: ["web"] },
        { id: "check", content: "check", depends_on: ["api", "web2"] },
      ],
    });

    // start_commit comes from the integration head of the step's own repository.
    const api = await claimStep(h, w, "build.api");
    expect(api.step).toMatchObject({ repository: API_REPO, start_commit: SHA("1") });
    const web = await claimStep(h, w, "build.web");
    expect(web.step).toMatchObject({ repository: WEB_REPO, start_commit: SHA("a") });
    expect(stepOf(await runDetail(h, a.user.token, runId), "build.check").repository).toBeNull();
    await done(h, w, api.attempt_id, { git: { head_commit: SHA("2") } });
    await done(h, w, web.attempt_id, { git: { head_commit: SHA("b") } });

    const merge = await claim(h, w);
    expect(merge.kind).toBe("MERGE");
    expect(merge.merge).toEqual({
      repositories: [
        repositoryState(API_REPO, SHA("1"), null, [{ step_id: "build.api", branch: `ginkgo/${runId}/build.api`, head_commit: SHA("2") }]),
        repositoryState(WEB_REPO, SHA("a"), null, [{ step_id: "build.web", branch: `ginkgo/${runId}/build.web`, head_commit: SHA("b") }]),
      ],
    });
    expect(await claim(h, w)).toBeNull();
    const call = (path: string, body: unknown) => h.call("POST", `/attempts/${merge.attempt_id}/${path}`, { token: w, body });

    const crossed = await call("pending-merge", { step_id: "build.web", head: SHA("c"), base: SHA("1") });
    expect(crossed.status).toBe(409);
    expect(crossed.body.error.code).toBe("INTEGRATION_HEAD_MISMATCH");
    const apiPending = await call("pending-merge", { step_id: "build.api", head: SHA("3"), base: SHA("1") });
    expect(apiPending.body.repositories.map((entry: { pending_merge: unknown }) => entry.pending_merge)).toEqual([
      { step_id: "build.api", head: SHA("3"), base: SHA("1") },
      null,
    ]);
    const webPending = await call("pending-merge", { step_id: "build.web", head: SHA("c"), base: SHA("a") });
    expect(webPending.body.repositories[1].pending_merge).toEqual({ step_id: "build.web", head: SHA("c"), base: SHA("a") });
    const wrongRepoHead = await call("merged", { step_id: "build.api", head: SHA("c") });
    expect(wrongRepoHead.body.error.code).toBe("INTEGRATION_HEAD_MISMATCH");
    const webMerged = await call("merged", { step_id: "build.web", head: SHA("c") });
    expect(webMerged.body).toEqual({
      repositories: [
        repositoryState(API_REPO, SHA("1"), { step_id: "build.api", head: SHA("3"), base: SHA("1") }, [
          { step_id: "build.api", branch: `ginkgo/${runId}/build.api`, head_commit: SHA("2") },
        ]),
        repositoryState(WEB_REPO, SHA("c"), null, []),
      ],
    });
    const apiMerged = await call("merged", { step_id: "build.api", head: SHA("3") });
    expect(apiMerged.body.repositories.map((entry: { integration_head: string }) => entry.integration_head)).toEqual([SHA("3"), SHA("c")]);
    const replay = await call("merged", { step_id: "build.web", head: SHA("c") });
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual(apiMerged.body);
    await done(h, w, merge.attempt_id);

    const web2 = await claimStep(h, w, "build.web2");
    expect(web2.step).toMatchObject({ repository: WEB_REPO, start_commit: SHA("c") });
    await done(h, w, web2.attempt_id, { git: { head_commit: SHA("d") } });
    const merge2 = await claim(h, w);
    const conflict = await h.call("POST", `/attempts/${merge2.attempt_id}/conflict`, { token: w, body: { step_id: "build.web2" } });
    expect(conflict.body.resolve_step_id).toBe("build.web2.resolve-1");
    expect(conflict.body.merge.repositories[1]).toEqual(repositoryState(WEB_REPO, SHA("c"), null, []));
    let detail = await runDetail(h, a.user.token, runId);
    expect(stepOf(detail, "build.web2.resolve-1")).toMatchObject({ type: "resolve", writes_code: true, repository: WEB_REPO, status: "READY" });
    expect(stepOf(detail, "build.check").depends_on).toEqual(["build.api", "build.web2", "build.web2.resolve-1"]);
    await done(h, w, merge2.attempt_id);

    const resolve = await claimStep(h, w, "build.web2.resolve-1");
    expect(resolve.step).toMatchObject({ repository: WEB_REPO, start_commit: SHA("c") });
    expect(resolve.step.resolves).toEqual({ step_id: "build.web2", branch: `ginkgo/${runId}/build.web2`, head_commit: SHA("d") });
    await done(h, w, resolve.attempt_id, { git: { head_commit: SHA("e") } });
    const merge3 = await claim(h, w);
    const adopt = await h.call("POST", `/attempts/${merge3.attempt_id}/adopt`, { token: w, body: { step_id: "build.web2.resolve-1", head: SHA("f") } });
    expect(adopt.body.repositories.map((entry: { integration_head: string }) => entry.integration_head)).toEqual([SHA("3"), SHA("f")]);
    await done(h, w, merge3.attempt_id);

    detail = await runDetail(h, a.user.token, runId);
    expect(stepStatuses(detail)["build.check"]).toBe("READY");
    await done(h, w, (await claimStep(h, w, "build.check")).attempt_id);
    await done(h, w, (await claimStep(h, w, "build.synthesis")).attempt_id, { stage_result: "PASS" });

    const deliver = await claimStep(h, w, "deliver.synthesis");
    const apiBranch = { repository: API_REPO, branch: BRANCH, commit: SHA("3") };
    const webBranch = { repository: WEB_REPO, branch: BRANCH, commit: SHA("f") };
    const deliverWith = (branches: unknown[]) =>
      complete(h, w, deliver.attempt_id, { outcome: "DONE", stage_result: "PASS", result_md: "delivered", git: { branches_delivered: branches } });
    expect((await deliverWith([{ ...apiBranch, repository: "git@example.com:acme/other.git" }])).status).toBe(400);
    expect((await deliverWith([apiBranch, { ...apiBranch, commit: SHA("4") }])).status).toBe(400);
    expect((await deliverWith([{ ...webBranch, branch: "main" }])).status).toBe(400);
    expect((await deliverWith([])).status).toBe(400);
    const ack = await deliverWith([webBranch, apiBranch]);
    expect(ack.body.run_status).toBe("DONE");

    const result = await h.call("GET", `/runs/${runId}/result`, { token: a.user.token });
    expect(result.body).toEqual({ run_id: runId, status: "DONE", result_md: "delivered", branches: [apiBranch, webBranch] });
    detail = await runDetail(h, a.user.token, runId);
    expect(detail.reason).toBe("BRANCH_DELIVERED");
    expect(detail.workspaces.map((entry: { integration_head: string }) => entry.integration_head)).toEqual([SHA("3"), SHA("f")]);
    const events = await h.db.sql`select payload from events where run_id = ${runId} and kind = 'BRANCH_DELIVERED' order by event_id`;
    expect(events.map((row) => row["payload"])).toEqual([
      { step_id: "deliver.synthesis", ...webBranch },
      { step_id: "deliver.synthesis", ...apiBranch },
    ]);
  });

  it("delivers only the repositories that changed", async () => {
    const a = await actors(h, "partial");
    const w = a.worker.token;
    const { runId } = await startTask(h, a.user.token);
    await runIntakeWithWorkspace(h, w, TWO_REPOS);
    await done(h, w, (await claimStep(h, w, "build.plan")).attempt_id, { nodes: [] });
    await done(h, w, (await claimStep(h, w, "build.synthesis")).attempt_id, { stage_result: "PASS" });
    const deliver = await claimStep(h, w, "deliver.synthesis");
    const webBranch = { repository: WEB_REPO, branch: BRANCH, commit: SHA("a") };
    await done(h, w, deliver.attempt_id, { outcome: "NO_OP", git: { branches_delivered: [webBranch] } });
    const result = await h.call("GET", `/runs/${runId}/result`, { token: a.user.token });
    expect(result.body.branches).toEqual([webBranch]);
    expect((await runDetail(h, a.user.token, runId)).reason).toBe("BRANCH_DELIVERED");
  });
});
