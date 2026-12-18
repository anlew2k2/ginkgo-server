// getRunTimeline reads one snapshot (protocol §14): a run change that commits while a page is being read, after its
// watermark and before its run status and pages, must not reach that page. Two test sessions hold table locks as
// barriers, so the commit lands exactly there on the real PostgreSQL; no sleeps and no database mocks.
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { actors, startTask, type Actors } from "../helpers/flow.ts";
import { createHarness, type CallResult, type Harness } from "../helpers/harness.ts";

type Outcome = { ok: true; reply: CallResult } | { ok: false; error: unknown };

/** A request observed from the moment it starts: `outcome` never rejects, and `settled` says whether it finished. */
interface ObservedRequest {
  outcome: Promise<Outcome>;
  settled: () => boolean;
}

function observe(request: Promise<CallResult>): ObservedRequest {
  let settled = false;
  const outcome = request.then(
    (reply): Outcome => {
      settled = true;
      return { ok: true, reply };
    },
    (error: unknown): Outcome => {
      settled = true;
      return { ok: false, error };
    },
  );
  return { outcome, settled: () => settled };
}

async function replyOf(request: ObservedRequest): Promise<CallResult> {
  const outcome = await request.outcome;
  if (!outcome.ok) throw new Error("the page request failed", { cause: outcome.error });
  return outcome.reply;
}

describe("getRunTimeline snapshot", () => {
  let h: Harness;
  let a: Actors;
  let barrier: postgres.Sql;

  beforeAll(async () => {
    h = await createHarness();
    a = await actors(h, "snapshot");
    barrier = postgres(h.db.url, { max: 3, onnotice: false });
  });
  afterAll(async () => {
    await barrier.end({ timeout: 5 });
    await h.close();
  });

  /**
   * Waits until some backend of this database waits for a lock that `pid` holds (polled, no fixed delay). A request
   * that finishes first cannot be waiting: its outcome is reported at once instead of polling on.
   */
  async function blockedBy(pid: number, request: ObservedRequest): Promise<void> {
    for (let polls = 0; polls < 20_000; polls += 1) {
      if (request.settled()) {
        const outcome = await request.outcome;
        throw new Error(`the page request finished before it waited for pid ${pid}`, { cause: outcome.ok ? outcome.reply.body : outcome.error });
      }
      const rows = await barrier`select exists (select 1 from pg_stat_activity
        where datname = current_database() and ${pid}::int = any(pg_blocking_pids(pid))) as blocked`;
      if (rows[0]?.["blocked"] === true) return;
    }
    throw new Error(`no backend waited for pid ${pid}`);
  }

  async function maxIds(runId: string): Promise<{ transition_id: string; event_id: string }> {
    const rows = await h.db.sql`select
      coalesce((select max(transition_id) from transitions where run_id = ${runId}), 0)::text as transition_id,
      coalesce((select max(event_id) from events where run_id = ${runId}), 0)::text as event_id`;
    return { transition_id: String(rows[0]?.["transition_id"]), event_id: String(rows[0]?.["event_id"]) };
  }

  it("a change committed between the watermark and the pages shows only on the next poll", async () => {
    const { runId } = await startTask(h, a.user.token, "quick");
    const before = await maxIds(runId);

    // Session E blocks the page's first statement (the watermark reads events); session T then holds tasks, which the
    // page reads next (run status), and makes the change.
    const sessionE = await barrier.reserve();
    const sessionT = await barrier.reserve();
    let request: ObservedRequest | undefined;
    let rollbackFailure: PromiseRejectedResult | undefined;
    try {
      const [e] = await sessionE`select pg_backend_pid() as pid`;
      const [t] = await sessionT`select pg_backend_pid() as pid`;
      await sessionE`begin`;
      await sessionE`lock table events in access exclusive mode`;

      request = observe(h.call("GET", `/runs/${runId}/timeline`, { token: a.user.token }));
      await blockedBy(Number(e?.["pid"]), request);

      await sessionT`begin`;
      await sessionT`lock table tasks in access exclusive mode`;
      await sessionE`commit`;
      await blockedBy(Number(t?.["pid"]), request);

      await sessionT`update runs set status = 'CANCELLING' where run_id = ${runId}`;
      await sessionT`insert into events (run_id, kind, payload) values (${runId}, 'RUN_CANCELLED', '{}'::jsonb)`;
      await sessionT`commit`;

      const page = await replyOf(request);
      expect(page.status).toBe(200);
      expect(page.body.run_status).toBe("RUNNING");
      expect(page.body.watermark).toEqual(before);
      expect(page.body.transitions.at(-1).transition_id).toBe(before.transition_id);
      expect(page.body.transitions.every((row: { to_status: string }) => row.to_status !== "CANCELLING")).toBe(true);
      expect(page.body.events).toEqual([]);
      expect(page.body.complete).toBe(true);

      const after = await maxIds(runId);
      expect(BigInt(after.transition_id)).toBeGreaterThan(BigInt(before.transition_id));
      const next = await h.call("GET", `/runs/${runId}/timeline?after=${page.body.next_cursor}`, { token: a.user.token });
      expect(next.body.run_status).toBe("CANCELLING");
      expect(next.body.watermark).toEqual(after);
      expect(next.body.transitions).toEqual([expect.objectContaining({ entity_kind: "run", to_status: "CANCELLING" })]);
      expect(next.body.events).toEqual([expect.objectContaining({ kind: "RUN_CANCELLED" })]);
      expect(next.body.complete).toBe(true);
    } finally {
      // Release both locks (each rollback on its own; after a commit it only warns), then join the request, which can
      // now finish, so it never outlives the test whatever failed above.
      const rollbacks = await Promise.allSettled([sessionE`rollback`, sessionT`rollback`]);
      sessionE.release();
      sessionT.release();
      if (request !== undefined) await request.outcome;
      rollbackFailure = rollbacks.find((result): result is PromiseRejectedResult => result.status === "rejected");
    }
    // Reached only when the test body passed; a failure above is reported as it is.
    if (rollbackFailure !== undefined) throw new Error("a barrier session did not roll back", { cause: rollbackFailure.reason });
  });
});
