-- Task dependency graph and optional size (FD3, FD4). Runs may wait for dependency tasks to finish.

ALTER TABLE tasks
  ADD COLUMN depends_on uuid[] NOT NULL DEFAULT '{}',
  ADD COLUMN size text CHECK (size IS NULL OR size IN ('S', 'M', 'L', 'XL'));

ALTER TABLE tasks
  ADD CONSTRAINT tasks_depends_on_len CHECK (cardinality(depends_on) <= 32);

CREATE INDEX tasks_depends_on ON tasks USING gin (depends_on);

ALTER TABLE runs DROP CONSTRAINT IF EXISTS runs_status_check;
ALTER TABLE runs DROP CONSTRAINT IF EXISTS runs_reason_check;

-- Recreate status/reason checks with WAITING_FOR_DEPS and DEPENDENCY_FAILED.
ALTER TABLE runs ADD CONSTRAINT runs_status_check
  CHECK (status IN ('RUNNING', 'WAITING_FOR_HITL', 'WAITING_FOR_DEPS', 'CANCELLING', 'DONE', 'FAILED', 'CANCELLED'));

ALTER TABLE runs ADD CONSTRAINT runs_reason_check
  CHECK (reason IS NULL OR reason IN ('STEP_ATTEMPTS_EXHAUSTED', 'STEP_BLOCKED', 'CANCELLED_BY_USER', 'DEPENDENCY_FAILED'));

DROP INDEX IF EXISTS runs_one_active_per_task;
CREATE UNIQUE INDEX runs_one_active_per_task ON runs (task_id)
  WHERE status IN ('RUNNING', 'WAITING_FOR_HITL', 'WAITING_FOR_DEPS', 'CANCELLING');
