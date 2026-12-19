# Ginkgo server protocol semantics

Companion to `openapi.yaml` (API 3.5). It fixes the deterministic rules the server applies and the formats shared with `ginkgo-worker` and `ginkgo-workflows`. Source: spec v3 `operations.md`, `workflows.md`, `decisions.md` (no Git orchestration: NG1–NG7). Where this file and the spec disagree, the spec wins and this file is fixed.

The server does no Git operation and has no notion of repository, branch or commit (NG2). Branches, commits, pushes and pull requests, when a task needs them, are the agent's work as the workflow instructs; the evidence is in `result.md`.

## 1. Published workflow site (shared with ginkgo-workflows and ginkgo-worker)

Base URL `W` = `GINKGO_WORKFLOWS_URL` (server) = `workflows_url` in `GET /meta` (worker). No trailing slash.

| URL | Content |
| --- | --- |
| `W/index.yaml` | Registry: `workflows: [{slug, current}]` |
| `W/versions.lock` | One line per released version: `<slug>/<version> sha256:<64 hex>`; lines starting with `#` and blank lines are ignored |
| `W/<slug>/<version>/<path>` | Files of a version |

### Version `index.yaml`

```yaml
actions: [ask-human]          # optional: extra actions plan nodes may use (files actions/<id>.md)
stages:
  - id: implement             # ^[a-z][a-z0-9-]{0,31}$
    instruction: stages/implement.md
    steps:
      - id: plan              # ^[a-z][a-z0-9-]{0,47}$
        type: plan            # plan | task | synthesis
        instruction: steps/implement-plan.md
        depends_on: []        # task only
        actions: [review-diff]
        session: fresh        # optional (API 3.2): continue (default) | fresh
```

Allowed keys only: top level `actions`, `stages`; stage `id`, `instruction`, `steps`; step `id`, `type`, `instruction`, `depends_on`, `actions`, `session`. The API 2.0 key `writes_code` is gone (NG6): an index that still has it breaks the structural rules like any other unknown key. The version's action catalogue is the union of top-level `actions` and every step's `actions`.

`session` (API 3.2) tells the worker which agent session runs the step; the server validates and stores it and acts on nothing else. `continue`, the default, goes on in the run's agent session on that worker, so the agent keeps what it learned in earlier steps and after a question to the user. `fresh` starts a session of its own that never becomes the run's session: for a step that must judge the run's work independently, such as a review. A replan synthesis (`<synthesis id>-<n>`) runs with its declared synthesis's `session`; plan and replan nodes continue. Any other value breaks the structural rules.

### Version file set and hash

The file set of a version is: `README.md`, `index.yaml`, every `instruction` path, and `actions/<id>.md` for every id in the action catalogue. Paths are relative to the version folder, use `/`, and are unique.

`workflow_hash` = `"sha256:" + hex(sha256(S))`, where `S` is the concatenation, for each file in the set sorted by path (byte order of the UTF-8 path), of:

```
<path> "\n" <decimal byte length of content> "\n" <content bytes> "\n"
```

Test vector: a set of two files `a.md` = `A` and `b/c.md` = `hello\n` hashes the bytes `a.md\n1\nA\nb/c.md\n6\nhello\n\n`.

Its hash is `sha256:74b03859c40fa29d9596a87bb34f6ba21749578ffc4243434e2b413d5999f7eb`.

### Server use (WF16, WF17)

- Registry: fetched from `W/index.yaml`, cached in memory 60 s. On fetch failure with a cached copy, the stale copy is used.
- First use of `(slug, version)`: fetch `versions.lock`, the version's `index.yaml`, `README.md` and every file of the set; compute the hash; it must equal the lock line. Store `(slug, version, hash, description, index)` in `workflow_versions`. Any failure while the row does not exist yet, including an `index.yaml` that breaks the structural rules (unknown keys, step-type rules, reserved ids, dependency cycles): `503 WORKFLOWS_UNAVAILABLE`.
- `GET /workflows` loads `current` of every workflow this way to read its `description`, so it also answers `503 WORKFLOWS_UNAVAILABLE` when the site is unreachable and a `current` version is not stored yet.
- `GINKGO_WORKFLOWS_URL` is required; the server has no default (the Pages URL is decided at deploy, Phase 6).
- `description` = first paragraph of `README.md`: skip leading blank lines and heading lines (`#`), then join lines until the next blank line, with single spaces.

## 2. Identity and tenancy

- `users(user_id, name, token_hash)`, `workers(worker_id, user_id, name, token_hash, last_seen_at)`. `token_hash` = hex sha256 of the full token string. Compare in constant time after lookup by hash.
- A user token reaches only `user` operations; a worker token reaches only `worker` operations. Wrong kind: `401`.
- A user sees only tasks with `tasks.user_id = caller`. Other users' resources: `404`.
- A worker may call attempt endpoints only for attempts it owns (`attempts.worker_id`). Otherwise `404`.
- `last_seen_at` updates on `claim` and `heartbeat`.

## 3. Statuses

| Entity | Statuses |
| --- | --- |
| Task (derived) | no run: `TODO`; else from the newest run: `RUNNING`→`IN_PROGRESS`, other run statuses map by name |
| Run | `RUNNING`, `WAITING_FOR_HITL`, `WAITING_FOR_DEPS`, `CANCELLING`, `DONE`, `FAILED`, `CANCELLED` |
| Stage | `RUNNING`, `PASS`, `NO_OP`, `FAILED`, `CANCELLED` (a stage is created `RUNNING` when it opens) |
| Step | `PENDING`, `READY`, `RUNNING`, `WAITING_FOR_HITL`, `DONE`, `NO_OP`, `FAILED`, `CANCELLED` |
| Attempt | `RUNNING`, `DONE`, `NO_OP`, `NEEDS_HUMAN`, `FAILED`, `CANCELLED`, `LEASE_LOST` |

Terminal runs: `DONE`, `FAILED`, `CANCELLED`. A task has at most one non-terminal run (`RUNNING`, `WAITING_FOR_HITL`, `WAITING_FOR_DEPS`, `CANCELLING`).

Run status refresh (after every change to a non-terminal, non-cancelling, non-`WAITING_FOR_DEPS` run): `WAITING_FOR_HITL` when no step is `READY` or `RUNNING` and at least one question is open; otherwise `RUNNING`.

Run `reason`: `STEP_ATTEMPTS_EXHAUSTED`, `INFRA_ATTEMPTS_EXHAUSTED` (API 3.5), `STEP_BLOCKED` (NG11), `CANCELLED_BY_USER`, or `DEPENDENCY_FAILED` (FD4). Task `reason`: run `reason` if set; `WAITING_FOR_ANSWER` when waiting for HITL; `WAITING_FOR_DEPENDENCIES` when the run is `WAITING_FOR_DEPS`; otherwise null.

## 3b. Task dependencies (FD3, FD4)

A task may list `depends_on` (uuid[], max 32; empty = none). On create/update: every id must be another task of the same user; no self-reference; the user's task graph must stay acyclic (`400 INVALID_REQUEST`). Optional `size` (`S`/`M`/`L`/`XL`) is client metadata only.

When a dependency task's newest run becomes `DONE`, `FAILED` or `CANCELLED`, the server re-evaluates every active run that lists it in `depends_on` and is `WAITING_FOR_DEPS` (promote to `RUNNING` + open stage 0, or fail with `DEPENDENCY_FAILED`).

## 4. Starting a run (O10, O11, WF5, FD4)

`POST /tasks/{id}/start` from `TODO`, `FAILED`, `CANCELLED`:
1. Resolve `current` of the task's workflow from the registry and load the version (section 1).
2. Insert the run with the pinned slug, version, hash and the caller's limits (`step_attempts`, `max_plan_steps`, `max_replans`, `step_timeout_minutes`).
3. Inspect each `depends_on` task's newest run: if any is `FAILED` or `CANCELLED`, set this run `FAILED` / `DEPENDENCY_FAILED` and stop. If any is missing or not `DONE`, set status `WAITING_FOR_DEPS` (no stage opened, not claimable). Otherwise open stage 0 as `RUNNING` (section 6).

## 5. Leases and lazy expiry (S7, W8)

- Lease: `lease_expires_at = now + 5 min` at claim and at each heartbeat. Use database time (`clock_timestamp()`).
- An attempt whose lease has passed is expired the first time anything touches it: `claim` (for all attempts, bounded batch), `heartbeat`/`complete`/`release`/`inputs` for that attempt, and reads of its run or task (after authorization, section 14). Expiry is: attempt `LEASE_LOST`, then the failure rules of section 8 as if the attempt failed with a counted cause. The run stays held by the same worker until its hold ends (section 7).
- Every worker write on an attempt whose status is not `RUNNING` or whose lease has passed returns `409 LEASE_LOST`, except `complete` and `release` replays (sections 7 and 8).

## 6. Graph rules

Step key = `<stage_id>.<local_id>`. Ordinal = creation order within the run (declared steps in `index.yaml` order).

**Opening a stage:** create the stage row `RUNNING`, then its declared steps with `source: DECLARED`, `instruction_step_id` = the declared id, `depends_on` mapped to keys, then readiness.

**Readiness** (run under the run lock after every change), for each `PENDING` step of a `RUNNING` stage:
- not synthesis: every `depends_on` step is `DONE` or `NO_OP`. A step with no `depends_on` is ready at once.
- synthesis: every other step of the stage is `DONE` or `NO_OP` (an earlier synthesis replaced by replan counts as `DONE`).

Several steps of a run may be `READY` at once; the claim still runs them one at a time (section 7).

**Plan `DONE`:** add each node as step `<stage>.<node.id>`, `source: PLAN`, `type: task`, `content` = node content, `depends_on` local ids mapped to keys of the same stage. A node id that collides with an existing key: `409 INVALID_STATE`. Reserved local ids, rejected with `400 INVALID_REQUEST`: `lock` (a ref component may not end in `.lock`), and `<declared synthesis id>-<digits>` of the stage (replan ids). A dependency on an unknown id or on a synthesis, or a dependency cycle among the new nodes: `400 INVALID_REQUEST` (state integrity: such a graph could never finish).

**Synthesis `DONE` with `nodes` (replan, O7):** the synthesis becomes `DONE`; nodes are added with `source: REPLAN` (same node rules as a plan); then a new synthesis `<stage>.<declared synthesis local id>-<r>` with `r = replans_used + 1`, `source: REPLAN`, `instruction_step_id` = declared synthesis id; `replans_used += 1`. `replans_used` counts the whole run, so `r` keeps increasing across stages and `max_replans` is a budget for the run. Since API 3.5 the server enforces it too: a replan when `replans_used >= max_replans` answers `409 INVALID_STATE` (the worker also checks `replans_left`).

**Plan budget (API 3.5).** A plan or replan completion with more than `max_plan_steps` nodes answers `400 INVALID_REQUEST`; the attempt stays `RUNNING` (section 8).

**Synthesis `DONE` with `stage_result`, or synthesis `NO_OP`:** the synthesis step becomes `DONE` (or `NO_OP`); the stage becomes `PASS`/`NO_OP` and stores the attempt's `result_md` as the stage result. The next stage opens; after the last stage, the run becomes `DONE`.

**Finishing early (`finish_run`):** a synthesis `DONE` with `stage_result` and `finish_run: true` closes its stage as above, then the run becomes `DONE` (reason null) in the same transaction instead of opening the next stage: no later stage is ever created, open questions close, and `RUN_DONE` is notified with the event payload `finished_early_at_stage: <stage_id>`. The run detail shows `finished_early_at_stage` (a `DONE` run with fewer stages than its workflow). On the last stage `finish_run` changes nothing.

**Run result** (`GET /runs/{id}/result`): the result of the last stage that closed with one, that is a `PASS`/`NO_OP` stage, or the `FAILED` stage of a `BLOCKED` attempt (its report, section 8); null before.

## 7. Claims, run holding and releases (NG1, NG3, NG4, NG8, NG9)

- Only runs with status `RUNNING` have claimable work. A claim gives one step; there is no other kind of work.
- **Holding (NG8).** `runs.worker_id` is the holder: set by a claim, in the same transaction. A worker may hold any number of runs. A finished run keeps its last holder.
- **The hold is a 1-hour lease (NG9).** `runs.hold_expires_at` = now + 1 hour whenever the holder claims, heartbeats or completes on that run. Where leases expire lazily (claims, reads of the run or task, `run-statuses`), a non-terminal held run whose hold has passed and that has no `RUNNING` attempt loses its holder: event `RUN_RELEASED {by: "lease", worker_name}`. A running attempt keeps the run held whatever the hold says.
- **Waiting for an answer (NG9).** When a run becomes `WAITING_FOR_HITL`, it loses its holder in the same transaction: event `RUN_RELEASED {by: "hitl", worker_name}`. After the answer, any free worker may claim it.
- **Attempts per worker (NG8).** The server sets no limit on how many `RUNNING` attempts a worker has, each in another run; the worker claims only while it has a free agent slot, and its `worker.max_agents` in `settings.yaml` is the only limit. The claim takes, first, a run the worker holds, else a run no worker holds (and the worker becomes its holder); each must be `RUNNING` with a `READY` step and no `RUNNING` attempt, in this order: task priority (`high` > `medium` > `low`), earlier run start, run id. `mode: personal` limits the unheld runs to the worker's own user's tasks (I3).
- **One step at a time (NG3).** A run never has two `RUNNING` attempts (unique index); a claim never picks a step of a run that has one. Within the run, the claim picks the `READY` step with the lowest stage index, then the lowest ordinal, so plan nodes run in creation order while `depends_on` still holds.
- **Lease expiry** (section 5) does not release the run: the step goes back to `READY` (counted against `infra_attempts`, section 8) and the run waits for the same worker to claim again, until the hold ends.
- **Worker release** `POST /attempts/{id}/release {reason}`: the worker cannot do the work (no usable provider, a missing tool or permission it cannot fix). Checks in `complete` order (section 8, with this body). The attempt becomes `CANCELLED` (no failure, not counted) and records who released it and why (`released_by`, `release_reason`, shown in `attempts.md`, section 10); its step becomes `READY` (`CANCELLED` in a `CANCELLING` run); `runs.worker_id` becomes null; event `RUN_RELEASED` with payload `{by: "worker", worker_name, reason}`; then readiness and status refresh. The response (`CompletionAck`) is stored like a completion, so the same body replays it and another body (or a later `complete`) answers `409 ATTEMPT_CLOSED`.
- **Release with affinity (API 3.5)** `{reason, keep_hold: true}`: as above, except that the run keeps its holder and its current `hold_expires_at` (not renewed) and no `RUN_RELEASED` is recorded. Only that worker claims the run until the hold lapses; then lazy hold expiry returns it to the pool. A later claim by the same worker renews the hold as any claim does, so the bound relies on the worker not claiming while it cannot run (`ginkgo-worker` pauses claims while every provider cools down) (`RUN_RELEASED {by: "lease"}`). The worker sets it when its run folder holds work of the run, so a transient release (shutdown, crash restart, every provider cooling down) does not move the run to a worker without that folder. The request hash covers `keep_hold` only when it is true, so a 3.4 body replays unchanged.
- **User release** `POST /runs/{id}/release {reason?}` (MCP `release_run`): the owner returns a non-terminal run to the pool, typically when its worker is gone. A finished run: `409 INVALID_STATE`. A run without holder and without a running attempt is returned unchanged (no event). Otherwise the same effect as a worker release, on the run's running attempt if there is one, with payload `{by: "user", reason?}`. The cancelled attempt has no stored response, so that worker's next `heartbeat`, `complete`, `release` or input read answers `409 LEASE_LOST`.
- **Run statuses (NG10)** `POST /run-statuses {run_ids: [1..200 uuids]}`: `{runs: [{run_id, status, finished_at}]}` for the given runs in which the calling worker has at least one attempt, ordered by run id; other ids are omitted. The worker deletes the folder of a finished run 7 days after `finished_at`.
- A worker that takes over a released run starts with an empty run folder and continues from the stored stage results (NG4, NG5).

## 8. Completing an attempt (O4, O5, O6)

Order of checks: attempt exists and belongs to the worker (`404`) → closed by the server (status `LEASE_LOST`, or closed without a stored response: a user release): `409 LEASE_LOST` → already closed otherwise: same body hash replays the stored response, else `409 ATTEMPT_CLOSED` → lease passed: expire, `409 LEASE_LOST` → shape rules (`400`) → apply.

Shape rules: `failure` present iff `outcome = FAILED`. `nodes` only on plan or synthesis with `DONE`. `stage_result` only on synthesis; synthesis `DONE` has exactly one of non-empty `nodes` or `stage_result`. `finish_run: true` only on a synthesis `DONE` with `stage_result` (section 6). Unknown fields (the API 2.0 `workspaces` and `git`) are rejected by the schema (`400`).

Apply, for an attempt of a non-terminal run:

| Outcome | Effect |
| --- | --- |
| `DONE` | Step `DONE`; plan/synthesis rules of section 6 (including `finish_run`) |
| `NO_OP` | Step `NO_OP` (synthesis: stage `NO_OP`) |
| `NEEDS_HUMAN` | Step `WAITING_FOR_HITL`; open question number `task.next_question_number++` with `body = result_md` |
| `FAILED` agent fault (`INVALID_OUTPUT`, `TIMEOUT`) | `failed_attempts += 1`; below `step_attempts`: step `READY`; else step `FAILED`, stage `FAILED`, run `FAILED` (`STEP_ATTEMPTS_EXHAUSTED`) |
| `FAILED` infrastructure fault (`PROVIDER`, `HARNESS`) or `LEASE_LOST` (API 3.5) | `infra_failures += 1`; below `infra_attempts`: step `READY`; else step `FAILED`, stage `FAILED`, run `FAILED` (`INFRA_ATTEMPTS_EXHAUSTED`). A lapsed lease or a provider outage does not use up the attempts the agent has to produce a valid result. |
| `FAILED` `BLOCKED` (NG11) | The agent concluded it cannot do the step. Not counted, never retried: step `FAILED`, stage `FAILED` with the attempt's `result_md` (the report) as its result, run `FAILED` (`STEP_BLOCKED`); the rest of the run is cancelled as for any run failure. `GET /runs/{id}/result` returns that report. |
| `CANCELLED` | Step `CANCELLED` if the run is `CANCELLING`, else `READY` (not counted) |

A `complete` rejected with `400` or `409` (other than replay) leaves the attempt `RUNNING`; the worker then sends `FAILED` `INVALID_OUTPUT` (or stops on `LEASE_LOST`).

For a terminal run, the attempt is recorded and nothing else changes. For a `CANCELLING` run, the attempt is recorded; a `DONE`/`NO_OP` step keeps that status (no nodes, stage transition or question applied); any other outcome makes the step `CANCELLED`; nothing is counted and readiness does not run. The run ends `CANCELLED`. After applying: readiness, run status refresh, `CANCELLING` → `CANCELLED` when no attempt is running, notifications (section 11). The stored response is returned on replay.

## 9. Cancel and failure fan-out (O3, O5)

- Cancel: run `CANCELLING`, `reason: CANCELLED_BY_USER`; every step not `DONE`/`NO_OP`/`RUNNING` becomes `CANCELLED`; open questions close; if no attempt runs, the run becomes `CANCELLED` at once.
- Heartbeat returns `cancel_requested: true` when the run is `CANCELLING`, `FAILED`, `CANCELLED` or `DONE`.
- When a run becomes `FAILED`, steps not finished become `CANCELLED`; a running attempt learns through heartbeat.

## 10. Inputs (O2)

The claim lists, in this order, with `name` = file name under `inputs/`:

| ref | name | When |
| --- | --- | --- |
| `task` | `task.md` | always: task content |
| `upstream` | `upstream.md` | when the task has `depends_on`: each dependency task with its newest run and that run's result (a DONE dependency may still have an unmerged pull request) |
| `transcript` | `transcript.md` | always: every question of the run with its answer, oldest first, after those of earlier runs of the same task |
| `stages/<id>` | `stages/<id>.md` | each closed earlier stage: its stored result |
| `plan` | `plan.md` | non-plan steps of a stage whose plan step is `DONE`: plan's `result_md` |
| `deps/<key>` | `deps/<key>.md` | each `depends_on` step; for synthesis, every other `DONE`/`NO_OP` step of the stage |
| `attempts` | `attempts.md` | always: earlier closed attempts of the step |

A step's result is the `result_md` of its last `DONE` or `NO_OP` attempt. `GET /attempts/{id}/inputs?ref=` serves only refs listed in that attempt's claim while it holds the lease.

`transcript.md`:

```
# Transcript

## Question #<n> — <step_id>

<body>

### Answer

<text, or "_Not answered yet._">
```

When the task was started again after a `FAILED` or `CANCELLED` run, the questions of its earlier runs come first, so the agent does not ask again what the user already answered. Only earlier runs (started before this one) that asked questions are listed, oldest run first, each run's questions by number, with the same blocks:

```
# Transcript

# Earlier run <run_id> (<status>)

## Question #<n> — <step_id>
...

# This run

<this run's blocks, or "_None._">
```

Without such earlier runs the file is exactly the single-run form above.

`transcript.md` renders a question that was closed without an answer (its run ended or was cancelled) as `_Closed without an answer._` instead of `_Not answered yet._` (API 3.5).

`attempts.md`:

```
# Earlier attempts

- Attempt <i> — <status>[ (<cause>)]: <detail, first 2000 chars, or "-">
- Attempt <i> — CANCELLED (released by <worker|user>): <release reason, first 2000 chars, or "-">
```

The second form is for an attempt a release cancelled (section 7).

Empty lists render the heading followed by `_None._`.

## 11. Notifications (X4)

After commit, when the task owner has `notify_webhook_url`: `POST` JSON `{event, task_id, run_id, summary}` with `event` ∈ `QUESTION_OPENED`, `RUN_DONE`, `RUN_FAILED`, `RUN_CANCELLED`. Sent in process after the response (fire-and-forget, failures logged); 5 s timeout; no retry. `summary` is at most 500 characters and never contains tokens.

## 12. Idempotency (K9)

`POST /tasks` (optional key) and `POST /tasks/{id}/answers` (required key) store `(user_id, operation, key, request_hash, status, body)`. Same key and hash: return the stored response. Same key, other hash: `409 IDEMPOTENCY_CONFLICT`.

## 13. Locking (S5)

Only transaction-scoped locks. Every mutation of a run locks the run row first (`FOR UPDATE`), then steps, then attempts. `claim` first updates the worker's row (`last_seen_at`), which serializes the claims of one worker so it never takes two runs; then it locks the held run, or a candidate, with `FOR UPDATE SKIP LOCKED` on the run row, so two workers never hold the same run's lock at once and a claim never waits behind a run another transaction holds (it answers `204` instead). No transaction waits on network I/O except the database.

## 14. User-scoped reads (API 3.4)

API 3.4 adds reads for ginkgo-web and amends existing replies. It is additive: no 3.3 path, field, parameter or status is removed or retyped, so a 3.3 client that ignores unknown fields keeps working. `GET /meta` reports `"3.4"`.

**Terms.**

- **Watermark**: a run's latest transition id and latest event id, `{transition_id, event_id}`, as decimal strings; `"0"` when the run has none yet. _Avoid_: cursor, revision id.
- **Revision**: one run at one watermark. Replies with the same watermark show the same revision of that run. _Avoid_: snapshot, except for `as_of`.
- **`as_of`**: database time (`clock_timestamp()`) of the read, RFC 3339 UTC. _Avoid_: last-updated as a stored column.
- **`origin_step_id`**: the step whose completion created a PLAN or REPLAN step. _Avoid_: parent step.
- **`result_kind`**: what a stage's stored result is: `synthesis`, `blocked_report` or `none`. _Avoid_: result type.
- **Authorize-then-expire (A19)**: a read resolves ownership before it expires anything. _Avoid_: expire-first.
- **Run status since**: the time of a run's latest status transition. _Avoid_: last updated.
- **Ready since**: when the run's longest-waiting claimable step became `READY`.
- **Current stage**: the open (`RUNNING`) stage of a run.
- **Foreign run / attempt**: a run or attempt of another user's task that the caller's share-mode worker holds or runs. _Avoid_: shared run.
- **Timeline cursor**: `t<transition_id>.e<event_id>`, the last transition and the last event a reader has seen of one run. _Avoid_: offset, page token, watermark (the watermark is the run's latest ids, the cursor the reader's).
- **Complete (timeline)**: a timeline page that reached the watermark of its own snapshot; a later page may still find newer rows. _Avoid_: done, finished.
- **Event projection**: the fixed mapping of a stored event's payload onto `RunEvent`. _Avoid_: event mapping, payload view.
- **Instruction content**: the stored `content` of a PLAN or REPLAN step, the instruction its plan or synthesis wrote. A DECLARED step has none on the server: its instruction is a file of the published workflow version (`instruction_step_id`). _Avoid_: step body.

**Authorize-then-expire (A19).** Every user operation on one task, run or attempt resolves ownership through `tasks.user_id` first; only then does it expire lapsed leases and holds of that task or run (section 5, bounded by the expiry batch), and it checks ownership again before it reads. A foreign or missing id answers `404` and expires nothing. An attempt belongs to the user who owns its run's task, never to a worker. `listTasks` has no foreign id and keeps expiring the caller's lapsed work.

**Routing.** Path parameters are validated by kind. Task, run and attempt ids are UUIDs: a malformed id answers `404` (it names nothing), except under `/attempts/`, where it answers `400` as for worker operations. `stage_id` and `step_id` outside their contract patterns answer `404`. `GET /workflows/{slug}/versions/{version}` validates `Slug` and `WorkflowVersion` (`v<major>.<minor>.<patch>`) instead of a UUID; a malformed value answers `400`.

**Revision of `getRun`.** `getRun` authorizes and expires first, then reads the run, its graph, its open questions and its watermark in one read-only `REPEATABLE READ` transaction without row locks, so the watermark matches the data returned. `as_of` is taken in the same transaction.

**Derived fields.** Never stored; times compare at the database's microsecond precision.

- `Stage.result_kind`: `synthesis` for `PASS` or `NO_OP`; `blocked_report` for `FAILED` with a stored report (NG11); otherwise `none`. `opened_at`/`closed_at` are the stage row's times.
- `Step.origin_step_id`: null for `DECLARED`; for `PLAN` the same-stage `plan` step; for `REPLAN` (nodes and the new synthesis) the same-stage `DONE` synthesis with the latest `updated_at` not after this step's `created_at` (the synthesis turns `DONE`, then the replan inserts its steps in the same transaction), the lowest `ordinal` on a tie.
- `Step.result_attempt_id`: the newest `DONE` or `NO_OP` attempt of the step by `finished_at`, then `started_at`, then the smaller `attempt_id` (the attempt whose `result_md` section 10 serves), or null.
- `Attempt.number`: position of the attempt in its step by `started_at`, then `attempt_id`, from 1. `released_by` and `release_reason` are what a release recorded (section 7).
- `Task.status_since`: `created_at` without a run; otherwise the time of the newest run's latest status transition. `Task.latest_run_workflow_version`: the newest run's pinned version, or null.
- `Question.body_bytes`: UTF-8 byte length of the stored body. `body_omitted` is true only when the caller asked for no bodies; `body` is then `""`.

**`listTasks` filters.** `task_ids`: one comma-separated list of 1 to 32 UUIDs; empty, more than 32 or malformed answers `400`; unknown or foreign ids are omitted. `depends_on=<task_id>`: the caller's tasks that list it. `updated_after`: tasks whose `updated_at` (written only by `updateTask`) is later. `include_question_bodies=false`: open questions without bodies, as above. Filters combine with `status`, `limit` and `cursor`. The reply's `as_of` is the database time taken before the tasks are read. An `updateTask` not yet committed at that moment can carry an `updated_at` earlier than `as_of` and still be invisible to this read, so an incremental poller passes `updated_after` = its previous `as_of` minus an overlap (ginkgo-web uses 60 s) and merges the replies by `task_id`.

**Monitoring reads.** `searchRuns`, `listQuestions` and `listWorkers` read; none of them writes except lazy expiry.

- `searchRuns` expires the caller's lapsed leases and holds (bounded by the expiry batch), takes `as_of`, then reads the caller's runs newest first by `(started_at, run_id)` in one statement. `status` is one or several run statuses, comma-separated; `started_after`, `started_before` and `status_changed_after` are strict; `latest_only` picks each task's newest run before the other filters apply. Item fields: `status_since` is the run status since (else `started_at`); `task_status` is the task's derived status (from its newest run); `current_stage_id` the current stage, null when none is open; `ready_step_count` and `ready_since` count the `READY` steps and give the earliest time one of them became `READY`; `hold_expires_at` only while the run is active and held; `worker_last_seen_at` is that of the worker `worker` names. As for `listTasks`, an incremental poller passes `status_changed_after` = its previous `as_of` minus an overlap and merges replies by `run_id`. The three time filters are compared at microsecond precision: a value must be an RFC 3339 time with at most six fractional digits, no leap second, an offset within ±23:59 and a UTC year from 1 to 9999 (the server applies the offset itself), else `400` before anything expires; items return `started_at` and `status_since` with microseconds, so a returned value used as a bound excludes its own run. `ready_since` takes, for each `READY` step, its latest transition to `READY` by `transition_id`, then the earliest of those times.
- `listQuestions` checks that `run_id`, when given, is a run of the task (otherwise `404`), authorizes the task and expires its lapsed work (A19), then reads the page by `number` and, with `run_id`, that run's watermark in one read-only `REPEATABLE READ` snapshot. Without `run_id` the watermark is null.
- `listWorkers` expires the caller's lapsed leases and holds, then reads in one snapshot: the caller's workers oldest first (at most 200, `truncated` when there are more); for each, the runs it holds and the attempts it runs for the caller's tasks (newest 100 each, counts of all), and the counts of foreign runs and attempts. `last_version` is the `worker_version` of its newest attempt. Another user's lapsed work is counted as stored, never expired.

Cursors of these reads are opaque, unpadded base64url; any other text, including another encoding of the same bytes, answers `400` before anything expires. A `listQuestions` cursor holds a question number from 1 to 2147483647.

**Idempotent replay across versions (K9).** A `createTask` body stored by API 3.3 is replayed with `status_since` = its `created_at`, `latest_run_workflow_version` = null, and question `body_omitted`/`body_bytes` filled from the stored body. The task is not re-read.

**Run timeline (`getRunTimeline`).** It authorizes and expires first, then reads the run status, `as_of`, the watermark and both pages in one read-only `REPEATABLE READ` transaction without row locks. `transitions` holds the run's transitions with an id after the cursor's `transition_id` and up to the watermark, ascending; `events` likewise after the cursor's `event_id`. `limit` (1 to 2000, default 1000) bounds each array separately. `after` defaults to `t0.e0`. `next_cursor` is the last transition id and the last event id returned, keeping the cursor's own id for an empty array. `complete` is true when both arrays reached the watermark; a cursor at or beyond the watermark (an id beyond the bigint range included) answers empty arrays, `complete: true` and the same cursor. A malformed `after` or `limit` answers `400`. Polling from the previous `next_cursor` loses nothing and repeats nothing: every writer of a run holds its row lock (section 13), so one run's transition and event ids commit in id order. Unlike `listTasks.as_of`, no overlap is needed.

**Event projection.** `RunEvent` copies `summary`, `finished_early_at_stage`, `attempt_id`, `step_id`, `worker_name` and `reason` when the stored payload holds a value of the right kind (a string; a UUID, a `StepKey` or a stage id where the field is one), and null otherwise; text longer than the contract allows is cut by code point. `released_by` is the payload's `by` of a `RUN_RELEASED` event (`lease`, `hitl`, `worker` or `user`), null for other kinds. `QUESTION_OPENED` stores only its summary, so its `attempt_id` and `step_id` are null.

**Drill-down reads.** Each authorizes and expires first, like `getRun`.

- `getStageResult`: the stage's stored result as is, with its `result_kind` (above); a stage the run does not have answers `404`.
- `getStep`: the step as `getRun` shows it, plus `run_id`, `stage_id`, its instruction content (null for a DECLARED step), its newest 200 attempts by `started_at`, then `attempt_id`, listed oldest first without `result_md`, and `attempts_total`. It is read in one snapshot; a step the run does not have answers `404`.
- `getAttempt`: the attempt as `getRun` shows it, plus `run_id` and its `result_md`, for the user who owns its run's task only, never for the user of the worker that ran it. No request hash, stored response, input refs, lease or worker id.
- `getWorkflowVersion`: a cached `workflow_versions` row with its index as stored. A cached version is not task data, so any authenticated user may read it and nothing expires. An uncached pair answers `404`; the published workflow site is never fetched (A17).

## 15. Resuming a run (API 3.5)

`POST /runs/{id}/resume {from_stage?}` (MCP `resume_run`) creates a new run of the run's task that continues where the run stopped instead of starting from stage 0. Recovery options, from the lightest: a step retry (automatic, section 8); a resume at the first stage that did not close; a resume at an earlier closed stage (`from_stage`, a stage restart); a new start (`POST /tasks/{id}/start`, current workflow version, stage 0); cancel.

Checks, after authorize-then-expire (A19), under the task lock:

- the run is the task's newest run and is `FAILED` or `CANCELLED`, so no other run of the task is active (`409 INVALID_STATE`);
- the task's content, workflow and dependencies did not change after the run started (`tasks.content_updated_at <= runs.started_at`; a priority or size edit does not count): stage results and answers were given for that specification (`409`);
- the run's workflow version is cached with the run's hash (`409`);
- `from_stage`, when given, names a stage of that version at or before the first stage that did not close (`400`).

Answer: `201` with the new run. Effect: a run row with the source run's `workflow_slug`, `workflow_version`, `workflow_hash` and `stage_count`, limits from the current settings (as a start), and `resumed_from_run_id` = the source run. Every stage before the resume point is copied with its status (`PASS` or `NO_OP`), stored result and original `opened_at`/`closed_at`; it has no steps in the new run, and its result reaches later steps as `stages/<id>` as usual. Dependencies are classified as at start (section 4): failed → the new run is `FAILED` `DEPENDENCY_FAILED`; waiting → `WAITING_FOR_DEPS`, and promotion opens the resume point (the next stage after the copied ones); ready → the resume point opens and the run settles. Questions and answers of earlier runs reach the new run through `transcript.md` (section 10). The source run is not changed.

A worker that claims a step of a resumed run sees `run.resumed_from_run_id` and takes over that run's folder when it still has it; otherwise the folder starts empty and the moved-run rules apply (NG4, NG5).

## 16. Transition guard (API 3.5)

A `BEFORE UPDATE OF status` trigger on `runs`, `stages`, `steps` and `attempts` rejects any status change outside the state machines of section 3: a terminal run, stage, step or attempt never changes status; a `CANCELLING` run only becomes `CANCELLED`; a stage only leaves `RUNNING`; a step moves `PENDING → READY | CANCELLED`, `READY → RUNNING | CANCELLED`, `RUNNING → READY | DONE | NO_OP | WAITING_FOR_HITL | FAILED | CANCELLED`, `WAITING_FOR_HITL → READY | CANCELLED`. A violation raises and rolls the transaction back (`500 INTERNAL`): it is a server defect, never a client error.
