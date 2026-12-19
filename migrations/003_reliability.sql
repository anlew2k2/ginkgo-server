-- API 3.5 reliability (system improvement 2026-12-19): infrastructure failures get their own budget (R-7), a failed
-- or cancelled run can be resumed into a new run that carries its closed stages (R-8), and illegal status transitions
-- are rejected by the database (R-10). Additive: existing rows keep their meaning.
--
-- Note: the comment on attempts_running_worker in 001_init.sql ("at most 2 attempts at once") predates NG8 as built;
-- the server sets no per-worker attempt limit (protocol §7). 001 is released and stays unedited.

-- R-7: counted failures split into agent faults (INVALID_OUTPUT, TIMEOUT -> failed_attempts, limit step_attempts)
-- and infrastructure faults (PROVIDER, HARNESS, LEASE_LOST -> infra_failures, limit infra_attempts).
ALTER TABLE settings ADD COLUMN infra_attempts integer NOT NULL DEFAULT 6 CHECK (infra_attempts BETWEEN 1 AND 20);
ALTER TABLE runs ADD COLUMN infra_attempts integer NOT NULL DEFAULT 6 CHECK (infra_attempts BETWEEN 1 AND 20);
ALTER TABLE steps ADD COLUMN infra_failures integer NOT NULL DEFAULT 0 CHECK (infra_failures >= 0);

ALTER TABLE runs DROP CONSTRAINT IF EXISTS runs_reason_check;
ALTER TABLE runs ADD CONSTRAINT runs_reason_check
  CHECK (reason IS NULL OR reason IN ('STEP_ATTEMPTS_EXHAUSTED', 'INFRA_ATTEMPTS_EXHAUSTED', 'STEP_BLOCKED', 'CANCELLED_BY_USER', 'DEPENDENCY_FAILED'));

-- R-8: when the task's content, workflow or dependencies last changed; a run started before that cannot be resumed
-- (its stage results and answers were for another specification). Priority and size edits do not count.
ALTER TABLE tasks ADD COLUMN content_updated_at timestamptz;
UPDATE tasks SET content_updated_at = updated_at;
ALTER TABLE tasks ALTER COLUMN content_updated_at SET NOT NULL, ALTER COLUMN content_updated_at SET DEFAULT clock_timestamp();

-- R-8: the run this run resumed (same task, same workflow version and hash). Its closed stages were carried over.
ALTER TABLE runs ADD COLUMN resumed_from_run_id uuid REFERENCES runs (run_id);
CREATE INDEX runs_resumed_from ON runs (resumed_from_run_id) WHERE resumed_from_run_id IS NOT NULL;

-- R-10: allowed status transitions (protocol §3). Terminal statuses never change; CANCELLING only ends CANCELLED.
CREATE FUNCTION ginkgo_guard_transition() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  allowed boolean;
BEGIN
  IF NEW.status IS NOT DISTINCT FROM OLD.status THEN
    RETURN NEW;
  END IF;
  allowed := CASE TG_TABLE_NAME
    WHEN 'runs' THEN CASE
      WHEN OLD.status IN ('DONE', 'FAILED', 'CANCELLED') THEN false
      WHEN OLD.status = 'CANCELLING' THEN NEW.status = 'CANCELLED'
      ELSE true END
    WHEN 'stages' THEN OLD.status = 'RUNNING'
    WHEN 'steps' THEN CASE OLD.status
      WHEN 'PENDING' THEN NEW.status IN ('READY', 'CANCELLED')
      WHEN 'READY' THEN NEW.status IN ('RUNNING', 'CANCELLED')
      WHEN 'RUNNING' THEN NEW.status IN ('READY', 'DONE', 'NO_OP', 'WAITING_FOR_HITL', 'FAILED', 'CANCELLED')
      WHEN 'WAITING_FOR_HITL' THEN NEW.status IN ('READY', 'CANCELLED')
      ELSE false END
    WHEN 'attempts' THEN OLD.status = 'RUNNING'
    ELSE false END;
  IF NOT allowed THEN
    RAISE EXCEPTION 'illegal % status transition % -> %', TG_TABLE_NAME, OLD.status, NEW.status
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER runs_guard BEFORE UPDATE OF status ON runs FOR EACH ROW EXECUTE FUNCTION ginkgo_guard_transition();
CREATE TRIGGER stages_guard BEFORE UPDATE OF status ON stages FOR EACH ROW EXECUTE FUNCTION ginkgo_guard_transition();
CREATE TRIGGER steps_guard BEFORE UPDATE OF status ON steps FOR EACH ROW EXECUTE FUNCTION ginkgo_guard_transition();
CREATE TRIGGER attempts_guard BEFORE UPDATE OF status ON attempts FOR EACH ROW EXECUTE FUNCTION ginkgo_guard_transition();
