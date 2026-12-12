-- Ginkgo server schema, version 1 (docs/protocol.md, docs/openapi.yaml). Edited in place for API 2.0 (multi-repository
-- runs, protocol §14) because nothing was released. Append-only after the first release: add a new version file, never
-- edit a released one. Enum values are CHECK constraints that mirror src/domain.

CREATE TABLE users (
  user_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE workers (
  worker_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users (user_id) ON DELETE CASCADE,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  last_seen_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- Shared settings per user (O11, X4). A missing row means the defaults at version 1.
CREATE TABLE settings (
  user_id uuid PRIMARY KEY REFERENCES users (user_id) ON DELETE CASCADE,
  version integer NOT NULL CHECK (version >= 1),
  step_attempts integer NOT NULL CHECK (step_attempts BETWEEN 1 AND 10),
  max_plan_steps integer NOT NULL CHECK (max_plan_steps BETWEEN 1 AND 200),
  max_replans integer NOT NULL CHECK (max_replans BETWEEN 0 AND 20),
  step_timeout_minutes integer NOT NULL CHECK (step_timeout_minutes BETWEEN 1 AND 1440),
  notify_webhook_url text CHECK (notify_webhook_url ~ '^https?://'),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE tasks (
  task_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users (user_id),
  content text NOT NULL CHECK (length(content) >= 1),
  priority text NOT NULL CHECK (priority IN ('high', 'medium', 'low')),
  workflow_slug text NOT NULL CHECK (workflow_slug ~ '^[a-z][a-z0-9-]{0,31}$'),
  next_question_number integer NOT NULL DEFAULT 1 CHECK (next_question_number >= 1),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX tasks_user_created ON tasks (user_id, created_at DESC, task_id DESC);

-- Cache of released workflow versions (WF17). `index` is the decoded version index.yaml.
CREATE TABLE workflow_versions (
  slug text NOT NULL CHECK (slug ~ '^[a-z][a-z0-9-]{0,31}$'),
  version text NOT NULL CHECK (version ~ '^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'),
  hash text NOT NULL CHECK (hash ~ '^sha256:[0-9a-f]{64}$'),
  description text NOT NULL,
  index jsonb NOT NULL,
  fetched_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (slug, version)
);

CREATE TABLE runs (
  run_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id uuid NOT NULL REFERENCES tasks (task_id),
  status text NOT NULL CHECK (status IN ('RUNNING', 'WAITING_FOR_HITL', 'CANCELLING', 'DONE', 'FAILED', 'CANCELLED')),
  reason text CHECK (reason IN ('STEP_ATTEMPTS_EXHAUSTED', 'START_COMMIT_MISSING', 'INTEGRATION_DIVERGED', 'MERGE_FAILED',
    'CANCELLED_BY_USER', 'BRANCH_DELIVERED')),
  workflow_slug text NOT NULL,
  workflow_version text NOT NULL,
  workflow_hash text NOT NULL,
  stage_count integer NOT NULL CHECK (stage_count >= 1),
  step_attempts integer NOT NULL CHECK (step_attempts BETWEEN 1 AND 10),
  max_plan_steps integer NOT NULL CHECK (max_plan_steps BETWEEN 1 AND 200),
  max_replans integer NOT NULL CHECK (max_replans BETWEEN 0 AND 20),
  step_timeout_minutes integer NOT NULL CHECK (step_timeout_minutes BETWEEN 1 AND 1440),
  replans_used integer NOT NULL DEFAULT 0 CHECK (replans_used >= 0),
  merge_failures integer NOT NULL DEFAULT 0 CHECK (merge_failures >= 0),
  next_ordinal integer NOT NULL DEFAULT 0 CHECK (next_ordinal >= 0),
  -- {step_id, recorded_at, workspaces: [{repository, base_branch, base_commit, integration_branch}]}; latest intent
  -- wins while the run has no run_workspaces rows; cleared when they are set (G1, MR3).
  intent jsonb,
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz,
  FOREIGN KEY (workflow_slug, workflow_version) REFERENCES workflow_versions (slug, version),
  CHECK ((status IN ('DONE', 'FAILED', 'CANCELLED')) = (finished_at IS NOT NULL))
);
-- A task has at most one non-terminal run (O10).
CREATE UNIQUE INDEX runs_one_active_per_task ON runs (task_id) WHERE status IN ('RUNNING', 'WAITING_FOR_HITL', 'CANCELLING');
CREATE INDEX runs_task_started ON runs (task_id, started_at DESC, run_id DESC);
CREATE INDEX runs_running ON runs (started_at) WHERE status = 'RUNNING';

-- The repositories of a run (MR1, MR10): set once by a synthesis; one integration branch name for all rows (checked by
-- the server). Written only under the lock of the runs row (protocol §13).
CREATE TABLE run_workspaces (
  run_id uuid NOT NULL REFERENCES runs (run_id),
  repository text NOT NULL CHECK (length(repository) BETWEEN 1 AND 1024),
  position integer NOT NULL CHECK (position BETWEEN 0 AND 19),
  base_branch text NOT NULL CHECK (length(base_branch) BETWEEN 1 AND 255),
  base_commit text NOT NULL CHECK (base_commit ~ '^[0-9a-f]{40}$'),
  integration_branch text NOT NULL CHECK (length(integration_branch) BETWEEN 1 AND 255),
  integration_head text NOT NULL CHECK (integration_head ~ '^[0-9a-f]{40}$'),
  -- {step_id, head, base} between pending-merge and merged (G3, MR5).
  pending_merge jsonb,
  -- Integration head verified on origin by the last stage's synthesis (G7, MR7).
  delivered_commit text CHECK (delivered_commit ~ '^[0-9a-f]{40}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (run_id, repository),
  UNIQUE (run_id, position)
);

CREATE TABLE stages (
  run_id uuid NOT NULL REFERENCES runs (run_id),
  stage_index integer NOT NULL CHECK (stage_index >= 0),
  stage_id text NOT NULL CHECK (stage_id ~ '^[a-z][a-z0-9-]{0,31}$'),
  status text NOT NULL CHECK (status IN ('RUNNING', 'PASS', 'NO_OP', 'FAILED', 'CANCELLED')),
  result_md text,
  opened_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  closed_at timestamptz,
  PRIMARY KEY (run_id, stage_index),
  UNIQUE (run_id, stage_id)
);

CREATE TABLE steps (
  run_id uuid NOT NULL,
  step_id text NOT NULL CHECK (step_id ~ '^[a-z][a-z0-9-]{0,31}\.[a-z][a-z0-9.-]{0,127}$'),
  stage_index integer NOT NULL,
  local_id text NOT NULL,
  ordinal integer NOT NULL CHECK (ordinal >= 0),
  type text NOT NULL CHECK (type IN ('plan', 'task', 'synthesis', 'resolve')),
  source text NOT NULL CHECK (source IN ('DECLARED', 'PLAN', 'REPLAN', 'RESOLVE')),
  instruction_step_id text,
  depends_on text[] NOT NULL DEFAULT '{}',
  writes_code boolean NOT NULL DEFAULT false,
  -- The repository a code-writing step changes (MR4); null for steps that do not write code, and for a declared
  -- code-writing step until its first claim in a single-repository run.
  repository text,
  actions text[] NOT NULL DEFAULT '{}',
  content text,
  status text NOT NULL CHECK (status IN ('PENDING', 'READY', 'RUNNING', 'WAITING_FOR_HITL', 'DONE', 'NO_OP', 'FAILED', 'CANCELLED')),
  failed_attempts integer NOT NULL DEFAULT 0 CHECK (failed_attempts >= 0),
  start_commit text CHECK (start_commit ~ '^[0-9a-f]{40}$'),
  head_commit text CHECK (head_commit ~ '^[0-9a-f]{40}$'),
  branch text,
  merge_state text NOT NULL DEFAULT 'NONE' CHECK (merge_state IN ('NONE', 'PENDING', 'MERGED', 'CONFLICT', 'ABANDONED')),
  merge_queued_at timestamptz,
  -- The conflicted step a RESOLVE step resolves (G4).
  resolves_step_id text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (run_id, step_id),
  UNIQUE (run_id, ordinal),
  FOREIGN KEY (run_id, stage_index) REFERENCES stages (run_id, stage_index),
  FOREIGN KEY (run_id, resolves_step_id) REFERENCES steps (run_id, step_id),
  FOREIGN KEY (run_id, repository) REFERENCES run_workspaces (run_id, repository),
  CHECK ((type = 'resolve') = (resolves_step_id IS NOT NULL)),
  CHECK (repository IS NULL OR writes_code),
  CHECK (merge_state = 'NONE' OR repository IS NOT NULL),
  CHECK (merge_state = 'NONE' OR (head_commit IS NOT NULL AND branch IS NOT NULL AND merge_queued_at IS NOT NULL))
);
CREATE INDEX steps_ready ON steps (run_id, stage_index, ordinal) WHERE status = 'READY';
CREATE INDEX steps_merge_pending ON steps (run_id, merge_queued_at, ordinal) WHERE merge_state = 'PENDING';

CREATE TABLE attempts (
  attempt_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id uuid NOT NULL REFERENCES runs (run_id),
  kind text NOT NULL CHECK (kind IN ('STEP', 'MERGE')),
  step_id text,
  -- Deleting a worker row revokes it; its attempts keep the name it had.
  worker_id uuid REFERENCES workers (worker_id) ON DELETE SET NULL,
  worker_name text NOT NULL,
  worker_version text NOT NULL CHECK (length(worker_version) BETWEEN 1 AND 64),
  workflow_version text,
  status text NOT NULL CHECK (status IN ('RUNNING', 'DONE', 'NO_OP', 'NEEDS_HUMAN', 'FAILED', 'CANCELLED', 'LEASE_LOST')),
  lease_expires_at timestamptz NOT NULL,
  -- Input refs listed in the claim, in order (O2); only these are readable.
  input_refs text[] NOT NULL DEFAULT '{}',
  failure_cause text CHECK (failure_cause IN ('PROVIDER', 'INVALID_OUTPUT', 'TIMEOUT', 'GIT', 'HARNESS', 'NO_ACCESS',
    'START_COMMIT_MISSING', 'INTEGRATION_DIVERGED')),
  failure_detail text,
  usage jsonb,
  result_md text,
  -- Idempotent complete: hash of the accepted body and the response it produced.
  request_hash text,
  response jsonb,
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz,
  FOREIGN KEY (run_id, step_id) REFERENCES steps (run_id, step_id),
  CHECK ((kind = 'STEP') = (step_id IS NOT NULL)),
  CHECK ((status = 'RUNNING') = (finished_at IS NULL)),
  CHECK ((failure_cause IS NULL) = (failure_detail IS NULL)),
  CHECK ((request_hash IS NULL) = (response IS NULL))
);
-- At most one RUNNING MERGE attempt per run (G2) and one RUNNING attempt per step.
CREATE UNIQUE INDEX attempts_one_running_merge ON attempts (run_id) WHERE kind = 'MERGE' AND status = 'RUNNING';
CREATE UNIQUE INDEX attempts_one_running_step ON attempts (run_id, step_id) WHERE kind = 'STEP' AND status = 'RUNNING';
CREATE INDEX attempts_running_lease ON attempts (lease_expires_at) WHERE status = 'RUNNING';
CREATE INDEX attempts_run ON attempts (run_id, started_at);

CREATE TABLE questions (
  task_id uuid NOT NULL REFERENCES tasks (task_id),
  number integer NOT NULL CHECK (number >= 1),
  run_id uuid NOT NULL,
  step_id text NOT NULL,
  attempt_id uuid NOT NULL REFERENCES attempts (attempt_id),
  body text NOT NULL,
  opened_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  answer text,
  answered_at timestamptz,
  closed_at timestamptz,
  PRIMARY KEY (task_id, number),
  FOREIGN KEY (run_id, step_id) REFERENCES steps (run_id, step_id),
  CHECK ((answer IS NULL) = (answered_at IS NULL)),
  CHECK (answer IS NULL OR closed_at IS NOT NULL)
);
CREATE INDEX questions_run ON questions (run_id, number);

-- Workers excluded from a run after NO_ACCESS (X3).
CREATE TABLE run_worker_exclusions (
  run_id uuid NOT NULL REFERENCES runs (run_id),
  worker_id uuid NOT NULL REFERENCES workers (worker_id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (run_id, worker_id)
);

-- Idempotency-Key records for POST /tasks and POST /tasks/{id}/answers (K9).
CREATE TABLE idempotency_keys (
  user_id uuid NOT NULL REFERENCES users (user_id) ON DELETE CASCADE,
  operation text NOT NULL,
  key text NOT NULL CHECK (length(key) BETWEEN 1 AND 128),
  request_hash text NOT NULL,
  status integer NOT NULL,
  body jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (user_id, operation, key)
);

-- Domain events of a run (notifications sent, branch delivered, lease lost, merge conflict).
CREATE TABLE events (
  event_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id uuid NOT NULL REFERENCES runs (run_id),
  kind text NOT NULL CHECK (kind IN ('QUESTION_OPENED', 'RUN_DONE', 'RUN_FAILED', 'RUN_CANCELLED', 'BRANCH_DELIVERED',
    'LEASE_LOST', 'MERGE_CONFLICT', 'WORKER_EXCLUDED')),
  payload jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX events_run ON events (run_id, event_id);

-- Status history written by triggers (K31). `cause` comes from the transaction-local setting `ginkgo.cause`.
CREATE TABLE transitions (
  transition_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id uuid NOT NULL,
  entity_kind text NOT NULL CHECK (entity_kind IN ('run', 'stage', 'step', 'attempt')),
  entity_id text NOT NULL,
  from_status text,
  to_status text NOT NULL,
  cause text,
  at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX transitions_run ON transitions (run_id, transition_id);

CREATE FUNCTION ginkgo_capture_transition() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  row_data jsonb := to_jsonb(NEW);
  kind text;
  entity text;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.status IS NOT DISTINCT FROM OLD.status THEN
    RETURN NULL;
  END IF;
  kind := CASE TG_TABLE_NAME WHEN 'runs' THEN 'run' WHEN 'stages' THEN 'stage' WHEN 'steps' THEN 'step' ELSE 'attempt' END;
  entity := CASE kind
    WHEN 'run' THEN row_data->>'run_id'
    WHEN 'stage' THEN row_data->>'stage_id'
    WHEN 'step' THEN row_data->>'step_id'
    ELSE row_data->>'attempt_id' END;
  INSERT INTO transitions (run_id, entity_kind, entity_id, from_status, to_status, cause)
  VALUES ((row_data->>'run_id')::uuid, kind, entity, CASE WHEN TG_OP = 'UPDATE' THEN OLD.status END, NEW.status,
    nullif(current_setting('ginkgo.cause', true), ''));
  RETURN NULL;
END $$;

CREATE TRIGGER runs_transition AFTER INSERT OR UPDATE OF status ON runs
  FOR EACH ROW EXECUTE FUNCTION ginkgo_capture_transition();
CREATE TRIGGER stages_transition AFTER INSERT OR UPDATE OF status ON stages
  FOR EACH ROW EXECUTE FUNCTION ginkgo_capture_transition();
CREATE TRIGGER steps_transition AFTER INSERT OR UPDATE OF status ON steps
  FOR EACH ROW EXECUTE FUNCTION ginkgo_capture_transition();
CREATE TRIGGER attempts_transition AFTER INSERT OR UPDATE OF status ON attempts
  FOR EACH ROW EXECUTE FUNCTION ginkgo_capture_transition();
