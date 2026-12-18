// getRunTimeline reads one snapshot (protocol §14): a run change that commits while a page is being read, after its
// watermark and before its run status and pages, must not reach that page. Two test sessions hold table locks as
// barriers, so the commit lands exactly there on the real PostgreSQL; no sleeps and no database mocks.
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { actors, startTask, type Actors } from "../helpers/flow.ts";
import { createHarness, type CallResult, type Harness } from "../helpers/harness.ts";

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

  /** Waits until some backend of this database waits for a lock that `pid` holds (polled, no fixed delay). */
  async function blockedBy(pid: number): Promise<void> {
    for (let polls = 0; polls < 20_000; polls += 1) {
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
    try {
      const [e] = await sessionE`select pg_backend_pid() as pid`;
      const [t] = await sessionT`select pg_backend_pid() as pid`;
      await sessionE`begin`;
      await sessionE`lock table events in access exclusive mode`;

      const pending: Promise<CallResult> = h.call("GET", `/runs/${runId}/timeline`, { token: a.user.token });
      await blockedBy(Number(e?.["pid"]));

      await sessionT`begin`;
      await sessionT`lock table tasks in access exclusive mode`;
      await sessionE`commit`;
      await blockedBy(Number(t?.["pid"]));

      await sessionT`update runs set status = 'CANCELLING' where run_id = ${runId}`;
      await sessionT`insert into events (run_id, kind, payload) values (${runId}, 'RUN_CANCELLED', '{}'::jsonb)`;
      await sessionT`commit`;

      const page = await pending;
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
      await sessionE`rollback`.catch(() => undefined);
      await sessionT`rollback`.catch(() => undefined);
      sessionE.release();
      sessionT.release();
    }
  });
});
