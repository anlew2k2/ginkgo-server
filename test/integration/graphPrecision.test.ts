// Derived run-graph fields at PostgreSQL's microsecond precision (protocol §14): attempt numbers, the result attempt
// and the REPLAN origin must not collapse times within one millisecond. Rows are seeded in this file's own database.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { stepResult } from "../../src/repositories/graph.ts";
import { actors, runDetail, startTask, stepOf, type Actors } from "../helpers/flow.ts";
import { createHarness, type Harness } from "../helpers/harness.ts";

/** UUID order is the opposite of time order for the numbered attempts. */
const EARLY = "ffffffff-ffff-4fff-8fff-ffffffffffff";
const LATE = "00000000-0000-4000-8000-000000000001";
/** Two DONE attempts finished within one millisecond; the older one has the smaller id. */
const OLDER_DONE = "aaaaaaaa-aaaa-4aaa-8aaa-000000000001";
const NEWER_DONE = "bbbbbbbb-bbbb-4bbb-8bbb-000000000002";
/** Two DONE attempts with identical times: the smaller id is the result (the documented order has no further key). */
const TIE_SMALL = "11111111-1111-4111-8111-000000000001";
const TIE_LARGE = "22222222-2222-4222-8222-000000000002";
/** Two DONE attempts finished at the same instant: the later start wins although its id is larger. */
const STARTED_EARLY = "33333333-3333-4333-8333-000000000001";
const STARTED_LATE = "cccccccc-cccc-4ccc-8ccc-000000000002";

const at = (micros: string): string => `2026-01-01 10:00:00.${micros}+00`;
const t = (second: number): string => `2026-01-02 10:00:${String(second).padStart(2, "0")}+00`;
const id = (n: number): string => `00000000-0000-4000-8000-0000000000${String(n).padStart(2, "0")}`;

describe("run-graph derivations in SQL", () => {
  let h: Harness;
  let a: Actors;
  let runId: string;

  beforeAll(async () => {
    h = await createHarness();
    a = await actors(h, "precision");
    ({ runId } = await startTask(h, a.user.token, "quick"));
    const sql = h.db.sql;
    await sql`insert into steps (run_id, step_id, stage_index, local_id, ordinal, type, source, status, created_at, updated_at) values
      (${runId}, 'only.syn-old', 0, 'syn-old', 100, 'synthesis', 'REPLAN', 'DONE', ${at("000050")}, ${at("000100")}),
      (${runId}, 'only.syn-new', 0, 'syn-new', 101, 'synthesis', 'REPLAN', 'DONE', ${at("000060")}, ${at("000900")}),
      (${runId}, 'only.child', 0, 'child', 102, 'task', 'REPLAN', 'PENDING', ${at("000950")}, ${at("000950")}),
      (${runId}, 'only.tied', 0, 'tied', 103, 'task', 'PLAN', 'DONE', ${at("000010")}, ${at("000010")}),
      (${runId}, 'only.fin-tie', 0, 'fin-tie', 104, 'task', 'PLAN', 'DONE', ${at("000010")}, ${at("000010")})`;
    // A second stage where two DONE syntheses share updated_at; the higher ordinal is inserted first.
    await sql`insert into stages (run_id, stage_index, stage_id, status) values (${runId}, 1, 'tie', 'RUNNING')`;
    await sql`insert into steps (run_id, step_id, stage_index, local_id, ordinal, type, source, status, created_at, updated_at) values
      (${runId}, 'tie.syn-hi', 1, 'syn-hi', 111, 'synthesis', 'REPLAN', 'DONE', ${at("000010")}, ${at("000700")})`;
    await sql`insert into steps (run_id, step_id, stage_index, local_id, ordinal, type, source, status, created_at, updated_at) values
      (${runId}, 'tie.syn-lo', 1, 'syn-lo', 110, 'synthesis', 'REPLAN', 'DONE', ${at("000010")}, ${at("000700")}),
      (${runId}, 'tie.kid', 1, 'kid', 112, 'task', 'REPLAN', 'PENDING', ${at("000800")}, ${at("000800")})`;
    await sql`insert into attempts (attempt_id, run_id, step_id, worker_name, worker_version, status, lease_expires_at, started_at, finished_at, result_md) values
      (${EARLY}, ${runId}, 'only.syn-old', 'seed', '0.1.0', 'CANCELLED', ${at("000100")}, ${at("000100")}, ${at("000200")}, null),
      (${LATE}, ${runId}, 'only.syn-old', 'seed', '0.1.0', 'CANCELLED', ${at("000900")}, ${at("000900")}, ${at("000950")}, null),
      (${OLDER_DONE}, ${runId}, 'only.syn-new', 'seed', '0.1.0', 'DONE', ${at("000010")}, ${at("000010")}, ${at("000100")}, 'older'),
      (${NEWER_DONE}, ${runId}, 'only.syn-new', 'seed', '0.1.0', 'DONE', ${at("000010")}, ${at("000010")}, ${at("000900")}, 'newer'),
      (${TIE_LARGE}, ${runId}, 'only.tied', 'seed', '0.1.0', 'DONE', ${at("000010")}, ${at("000010")}, ${at("000500")}, 'large'),
      (${TIE_SMALL}, ${runId}, 'only.tied', 'seed', '0.1.0', 'DONE', ${at("000010")}, ${at("000010")}, ${at("000500")}, 'small'),
      (${STARTED_EARLY}, ${runId}, 'only.fin-tie', 'seed', '0.1.0', 'DONE', ${at("000100")}, ${at("000100")}, ${at("000600")}, 'early start'),
      (${STARTED_LATE}, ${runId}, 'only.fin-tie', 'seed', '0.1.0', 'DONE', ${at("000300")}, ${at("000300")}, ${at("000600")}, 'late start')`;
  });
  afterAll(async () => {
    await h.close();
  });

  async function get(path: string): Promise<any> {
    const reply = await h.call("GET", path, { token: a.user.token });
    expect(reply.status).toBe(200);
    return reply.body;
  }

  it("numbers attempts by started_at at full precision, then attempt_id (getRun, getStep, getAttempt)", async () => {
    const detail = await runDetail(h, a.user.token, runId);
    const numbers = Object.fromEntries(detail.attempts.map((attempt: { attempt_id: string; number: number }) => [attempt.attempt_id, attempt.number]));
    expect([numbers[EARLY], numbers[LATE]]).toEqual([1, 2]);

    const step = await get(`/runs/${runId}/steps/only.syn-old`);
    expect(step.attempts.map((attempt: { attempt_id: string; number: number }) => [attempt.attempt_id, attempt.number])).toEqual([
      [EARLY, 1],
      [LATE, 2],
    ]);
    expect((await get(`/attempts/${EARLY}`)).number).toBe(1);
    expect((await get(`/attempts/${LATE}`)).number).toBe(2);
  });

  it("picks the result attempt by finished_at at full precision, then started_at, then the smaller id, as stepResult does", async () => {
    const detail = await runDetail(h, a.user.token, runId);
    expect(stepOf(detail, "only.syn-new").result_attempt_id).toBe(NEWER_DONE);
    expect(stepOf(detail, "only.tied").result_attempt_id).toBe(TIE_SMALL);
    expect((await get(`/runs/${runId}/steps/only.syn-new`)).result_attempt_id).toBe(NEWER_DONE);
    expect((await get(`/runs/${runId}/steps/only.tied`)).result_attempt_id).toBe(TIE_SMALL);
    // The input a dependent step reads (protocol §10) is the same attempt's result.
    expect(await stepResult(h.db.sql, runId, "only.syn-new")).toBe("newer");
    expect(await stepResult(h.db.sql, runId, "only.tied")).toBe("small");
  });

  it("breaks a finished_at tie by the later started_at before the attempt id, as stepResult does", async () => {
    const detail = await runDetail(h, a.user.token, runId);
    expect(stepOf(detail, "only.fin-tie").result_attempt_id).toBe(STARTED_LATE);
    expect((await get(`/runs/${runId}/steps/only.fin-tie`)).result_attempt_id).toBe(STARTED_LATE);
    expect(await stepResult(h.db.sql, runId, "only.fin-tie")).toBe("late start");
  });

  it("breaks an updated_at tie between REPLAN origin candidates by the lowest ordinal", async () => {
    const detail = await runDetail(h, a.user.token, runId);
    expect(stepOf(detail, "tie.kid").origin_step_id).toBe("tie.syn-lo");
    expect((await get(`/runs/${runId}/steps/tie.kid`)).origin_step_id).toBe("tie.syn-lo");
  });

  it("derives a REPLAN origin from the DONE synthesis with the latest updated_at at full precision", async () => {
    const detail = await runDetail(h, a.user.token, runId);
    expect(stepOf(detail, "only.child").origin_step_id).toBe("only.syn-new");
    expect((await get(`/runs/${runId}/steps/only.child`)).origin_step_id).toBe("only.syn-new");
    // A PLAN step's origin is the same-stage plan step; the quick workflow has none.
    expect(stepOf(detail, "only.tied").origin_step_id).toBeNull();
  });

  it("keeps the derivation rules across steps and stages (cases of the former in-memory derivations)", async () => {
    const { runId: other } = await startTask(h, a.user.token, "quick");
    const sql = h.db.sql;
    await sql`insert into stages (run_id, stage_index, stage_id, status) values (${other}, 1, 'b', 'RUNNING')`;
    await sql`insert into steps (run_id, step_id, stage_index, local_id, ordinal, type, source, status, created_at, updated_at) values
      (${other}, 'only.plan', 0, 'plan', 200, 'plan', 'DECLARED', 'DONE', ${t(0)}, ${t(5)}),
      (${other}, 'only.a', 0, 'a', 201, 'task', 'PLAN', 'DONE', ${t(5)}, ${t(5)}),
      (${other}, 'only.syn', 0, 'syn', 202, 'synthesis', 'DECLARED', 'DONE', ${t(0)}, ${t(20)}),
      (${other}, 'only.x', 0, 'x', 203, 'task', 'REPLAN', 'PENDING', ${t(20)}, ${t(20)}),
      (${other}, 'only.syn-1', 0, 'syn-1', 204, 'synthesis', 'REPLAN', 'DONE', ${t(20)}, ${t(40)}),
      (${other}, 'only.y', 0, 'y', 205, 'task', 'REPLAN', 'RUNNING', ${t(41)}, ${t(41)}),
      (${other}, 'only.syn-2', 0, 'syn-2', 206, 'synthesis', 'REPLAN', 'READY', ${t(41)}, ${t(50)}),
      (${other}, 'only.z', 0, 'z', 207, 'task', 'REPLAN', 'PENDING', ${t(51)}, ${t(51)}),
      (${other}, 'b.plan', 1, 'plan', 208, 'plan', 'DECLARED', 'PENDING', ${t(0)}, ${t(0)}),
      (${other}, 'b.n', 1, 'n', 209, 'task', 'PLAN', 'PENDING', ${t(0)}, ${t(0)})`;
    await sql`insert into attempts (attempt_id, run_id, step_id, worker_name, worker_version, status, lease_expires_at, started_at, finished_at, failure_cause, failure_detail) values
      (${id(12)}, ${other}, 'only.a', 'seed', '0.1.0', 'DONE', ${t(30)}, ${t(30)}, ${t(31)}, null, null),
      (${id(11)}, ${other}, 'only.a', 'seed', '0.1.0', 'FAILED', ${t(10)}, ${t(10)}, ${t(11)}, 'PROVIDER', 'x'),
      (${id(10)}, ${other}, 'only.a', 'seed', '0.1.0', 'LEASE_LOST', ${t(10)}, ${t(10)}, ${t(11)}, null, null),
      (${id(20)}, ${other}, 'only.x', 'seed', '0.1.0', 'DONE', ${t(10)}, ${t(10)}, ${t(12)}, null, null),
      (${id(30)}, ${other}, 'only.syn-1', 'seed', '0.1.0', 'DONE', ${t(1)}, ${t(1)}, ${t(5)}, null, null),
      (${id(31)}, ${other}, 'only.syn-1', 'seed', '0.1.0', 'NO_OP', ${t(2)}, ${t(2)}, ${t(9)}, null, null),
      (${id(32)}, ${other}, 'only.syn-1', 'seed', '0.1.0', 'FAILED', ${t(3)}, ${t(3)}, ${t(12)}, 'HARNESS', 'x')`;
    await sql`insert into attempts (attempt_id, run_id, step_id, worker_name, worker_version, status, lease_expires_at, started_at)
      values (${id(40)}, ${other}, 'only.y', 'seed', '0.1.0', 'RUNNING', now() + interval '1 hour', ${t(4)})`;

    const detail = await runDetail(h, a.user.token, other);
    const origins = Object.fromEntries(
      ["only.plan", "only.a", "only.syn", "only.x", "only.syn-1", "only.y", "only.syn-2", "only.z", "b.plan", "b.n"].map((stepId) => [
        stepId,
        stepOf(detail, stepId).origin_step_id,
      ]),
    );
    expect(origins).toEqual({
      "only.plan": null,
      "only.a": "only.plan",
      "only.syn": null,
      "only.x": "only.syn",
      "only.syn-1": "only.syn",
      "only.y": "only.syn-1",
      "only.syn-2": "only.syn-1",
      "only.z": "only.syn-1",
      "b.plan": null,
      "b.n": "b.plan",
    });
    const numbers = Object.fromEntries(detail.attempts.map((attempt: { attempt_id: string; number: number }) => [attempt.attempt_id, attempt.number]));
    expect([numbers[id(10)], numbers[id(11)], numbers[id(12)], numbers[id(20)]]).toEqual([1, 2, 3, 1]);
    expect(stepOf(detail, "only.syn-1").result_attempt_id).toBe(id(31));
    expect(stepOf(detail, "only.a").result_attempt_id).toBe(id(12));
    expect(stepOf(detail, "only.y").result_attempt_id).toBeNull();
    const step = (await h.call("GET", `/runs/${other}/steps/only.a`, { token: a.user.token })).body;
    expect(step.attempts.map((attempt: { attempt_id: string; number: number }) => [attempt.attempt_id, attempt.number])).toEqual([
      [id(10), 1],
      [id(11), 2],
      [id(12), 3],
    ]);
    expect(step).toMatchObject({ origin_step_id: "only.plan", result_attempt_id: id(12), attempts_total: 3 });
  });
});
