# Ginkgo server protocol semantics

Companion to `openapi.yaml` (API 2.0). It fixes the deterministic rules the server applies and the formats shared with `ginkgo-worker` and `ginkgo-workflows`. Source: spec v3 `operations.md`, `workflows.md`, `decisions.md` (multi-repository model: MR1–MR11). Where this file and the spec disagree, the spec wins and this file is fixed.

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
        writes_code: false    # task only; default false
        actions: [review-diff]
```

Allowed keys only: top level `actions`, `stages`; stage `id`, `instruction`, `steps`; step `id`, `type`, `instruction`, `depends_on`, `writes_code`, `actions`. The version's action catalogue is the union of top-level `actions` and every step's `actions`.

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
| Run | `RUNNING`, `WAITING_FOR_HITL`, `CANCELLING`, `DONE`, `FAILED`, `CANCELLED` |
| Stage | `RUNNING`, `PASS`, `NO_OP`, `FAILED`, `CANCELLED` (a stage is created `RUNNING` when it opens) |
| Step | `PENDING`, `READY`, `RUNNING`, `WAITING_FOR_HITL`, `DONE`, `NO_OP`, `FAILED`, `CANCELLED` |
| Attempt | `RUNNING`, `DONE`, `NO_OP`, `NEEDS_HUMAN`, `FAILED`, `CANCELLED`, `LEASE_LOST` |

Terminal runs: `DONE`, `FAILED`, `CANCELLED`. A task has at most one non-terminal run.

Run status refresh (after every change to a non-terminal, non-cancelling run): `WAITING_FOR_HITL` when no step is `READY` or `RUNNING`, no `MERGE` attempt is running, no step has `merge_state: PENDING`, and at least one question is open; otherwise `RUNNING`.

Task `reason`: run `reason` if set; `WAITING_FOR_ANSWER` when waiting; `NO_ELIGIBLE_WORKER` when the run has claimable work and every worker row is excluded from the run; otherwise null.

## 4. Starting a run (O10, O11, WF5)

`POST /tasks/{id}/start` from `TODO`, `FAILED`, `CANCELLED`:
1. Resolve `current` of the task's workflow from the registry and load the version (section 1).
2. Insert the run with the pinned slug, version, hash and the caller's limits (`step_attempts`, `max_plan_steps`, `max_replans`, `step_timeout_minutes`).
3. Open stage 0 (section 6).

## 5. Leases and lazy expiry (S7, W8)

- Lease: `lease_expires_at = now + 5 min` at claim and at each heartbeat. Use database time (`clock_timestamp()`).
- An attempt whose lease has passed is expired the first time anything touches it: `claim` (for all attempts, bounded batch), `heartbeat`/`complete`/Git endpoints for that attempt, and reads of its run or task. Expiry is: attempt `LEASE_LOST`, then the failure rules of section 8 as if the attempt failed with a counted cause.
- Every worker write on an attempt whose status is not `RUNNING` or whose lease has passed returns `409 LEASE_LOST`, except `complete` replays (section 8).

## 6. Graph rules

Step key = `<stage_id>.<local_id>`. Ordinal = creation order within the run (declared steps in `index.yaml` order).

**Opening a stage:** create the stage row `RUNNING`, then its declared steps with `source: DECLARED`, `instruction_step_id` = the declared id, `depends_on` mapped to keys, then readiness.

**Readiness** (run under the run lock after every change), for each `PENDING` step of a `RUNNING` stage:
- not synthesis: every `depends_on` step is *satisfied*. A step with no `depends_on` is ready at once.
- *satisfied(d)*: `d` is `DONE` or `NO_OP` and its `merge_state` is `NONE` or `MERGED`; or `d` has `merge_state: CONFLICT` and its latest resolve step is satisfied (recursive). This also covers nodes created after the conflict.
- synthesis: every other step of the stage is `DONE` or `NO_OP` (an earlier synthesis replaced by replan counts as `DONE`), and no step of the run has `merge_state: PENDING`.

**Plan `DONE`:** add each node as step `<stage>.<node.id>`, `source: PLAN`, `type: task`, `content` = node content, `depends_on` local ids mapped to keys of the same stage, `repository` = node `repository`. A node id that collides with an existing key: `409 INVALID_STATE`. Reserved local ids, rejected with `400 INVALID_REQUEST`: `lock` (a ref component may not end in `.lock`), and `<declared synthesis id>-<digits>` of the stage (replan ids). A dependency on an unknown id or on a synthesis, or a dependency cycle among the new nodes: `400 INVALID_REQUEST` (state integrity: such a graph could never finish).

**Node repository (MR4):** a node with `writes_code: true` must carry `repository`, a node without it must not, and `repository` must name an entry of the run's `workspaces` or of the `workspaces` sent in the same completion (applied first). Any violation: `400 INVALID_REQUEST` (state integrity: the step could never get a start commit). So a plan cannot add code-writing nodes before the run has workspaces.

**Synthesis `DONE` with `nodes` (replan, O7):** the synthesis becomes `DONE`; nodes are added with `source: REPLAN` (same node rules as a plan); then a new synthesis `<stage>.<declared synthesis local id>-<r>` with `r = replans_used + 1`, `source: REPLAN`, `instruction_step_id` = declared synthesis id; `replans_used += 1`. `replans_used` counts the whole run, so `r` keeps increasing across stages and `max_replans` is a budget for the run. The server does not enforce `max_replans` (the worker checks `replans_left`).

**Synthesis `DONE` with `stage_result`, or synthesis `NO_OP`:** the synthesis step becomes `DONE` (or `NO_OP`); the stage becomes `PASS`/`NO_OP` and stores the attempt's `result_md` as the stage result. The next stage opens; after the last stage, the run becomes `DONE`.

**Code-writing steps (G5, MR4):** each targets exactly one repository, `steps.repository`:
- a plan or replan node: its `repository`;
- a RESOLVE step: the repository of the step it resolves, set when it is created;
- a declared step with `writes_code: true` (no repository in `index.yaml`): at its first claim, if `repository` is null and the run has exactly one workspace, set `repository` to it. With zero or several workspaces it stays null; the claim carries `repository: null` and `start_commit: null`, and the worker fails the attempt `FAILED`/`GIT`.

At claim, if the step has a `repository` and `start_commit` is null, set `start_commit` = that repository's `integration_head`. On `DONE`/`NO_OP` with `git.head_commit` different from `start_commit`: store `head_commit`, `branch = ginkgo/<run_id>/<step_id>`, `merge_state: PENDING`, `merge_queued_at = now`. Otherwise `merge_state: NONE`. The step branch name stays unique per origin because `run_id` and `step_id` are, so it carries no repository part.

## 7. Merge work (G2–G4, MR5)

- Only runs with status `RUNNING` have claimable work (STEP or MERGE). A run has MERGE work when some step has `merge_state: PENDING` and no `MERGE` attempt of the run is `RUNNING`. A run has at most one running `MERGE` attempt whatever the number of repositories; one attempt merges the pending steps of every repository, one at a time.
- When a run becomes terminal or `CANCELLING`, every step with `merge_state: PENDING` becomes `ABANDONED`.
- `merge` in the claim (and the response of every merge endpoint): `repositories`, one entry per workspace of the run in `workspaces` order, each with `repository`, `integration_branch`, `integration_head`, `pending_merge`, and `pending` = that repository's steps with `merge_state: PENDING` ordered by `merge_queued_at`, then ordinal (at most 20 per repository).
- The merge endpoints stay keyed by `step_id`. The server derives the repository from `steps.repository` of that step; every comparison below uses that repository's row.
- `pending-merge {step_id, head, base}`: requires the step `PENDING` and its repository's `integration_head == base`; sets that repository's `pending_merge`. Else `409 INTEGRATION_HEAD_MISMATCH`.
- `merged {step_id, head}`: requires the repository's `pending_merge == {step_id, head}`; sets its `integration_head = head`, clears its `pending_merge`, step `merge_state: MERGED`, then readiness. If the step is already `MERGED` and the repository's `integration_head == head`, returns the current state (idempotent).
- `adopt {step_id, head}`: requires the step `PENDING`; same effect as `merged`. Replay (step already `MERGED` and the repository's `integration_head == head`) returns the current state.
- `conflict {step_id}`: replay (step already `CONFLICT`) returns the existing latest resolve step and the current state. Otherwise requires the step `PENDING`; step `merge_state: CONFLICT`; clears its repository's `pending_merge` if it names that step; creates `<step_id>.resolve-<n>` (n = 1 + earlier resolves of that step) with `type: resolve`, `source: RESOLVE`, `writes_code: true`, `repository` of the conflicted step, no `depends_on`, `resolves = {step_id, branch, head_commit}` of the conflicted step, ordinal next; every `PENDING` step whose `depends_on` contains the conflicted step also depends on the resolve step (added, the original stays, C11); readiness.
- MERGE `complete`: `DONE` resets `run.merge_failures` to 0. `FAILED` with `INTEGRATION_DIVERGED` fails the run (`reason: INTEGRATION_DIVERGED`), whichever repository diverged. `FAILED` with `NO_ACCESS` inserts `(run_id, worker_id)` into `run_worker_exclusions` and is not counted. Any other `FAILED` or `LEASE_LOST` adds 1 to `merge_failures`; at 3 the run fails with `MERGE_FAILED`. `CANCELLED` changes nothing else. Failure scope is the run, not the repository (MR6).

## 7a. Workspaces and the integration-branch intent (G1, MR1–MR3)

A run's workspace is a set of repositories, stored as one `run_workspaces` row per repository (section 14). Each entry has `repository`, `base_branch`, `base_commit`, `integration_branch`, and, once set, `integration_head` (starts at `base_commit`). Every entry of a run has the same `integration_branch`. A run without code changes has no rows; a single-repository run has one. The set is written once, by the synthesis `complete` that carries `workspaces`, and never changes afterwards.

**Set rules** (intents and `complete`, `400 INVALID_REQUEST`): 1 to 20 entries; every `repository` appears once (compared byte for byte); every `integration_branch` is the same; the integration branch is not `ginkgo` and not under `ginkgo/`.

- `intents {workspaces}` is accepted from a STEP attempt of a synthesis while the run has no workspaces (else `409 INVALID_STATE` for other attempts). It stores `run.intent = {step_id, recorded_at, workspaces}` with the whole set; a later intent from any synthesis of the run replaces it (last one wins). Repeating the same intent from the same step (same entries in the same order) is idempotent and returns the stored intent. When the run has workspaces: `409 WORKSPACE_ALREADY_SET`.
- The claim returns `run.intent` while the run has no workspaces, so a retry can apply G1 recovery per repository: the integration branch exists on origin at `base_commit` and `run.intent` was recorded by this step with an identical entry → that repository counts as created. An existing branch at any other commit, or without such an entry, makes the worker report `FAILED`/`INVALID_OUTPUT` for the whole set (counted; the agent chooses another name). The server is not involved in that check.

## 8. Completing an attempt (O4, O5, O6)

Order of checks: attempt exists and belongs to the worker (`404`) → closed with status `LEASE_LOST`: `409 LEASE_LOST` → already closed otherwise: same body hash replays the stored response, else `409 ATTEMPT_CLOSED` → lease passed: expire, `409 LEASE_LOST` → shape rules (`400`) → apply.

Shape rules: `failure` present iff `outcome = FAILED`. `nodes` only on plan or synthesis with `DONE`. `stage_result` only on synthesis; synthesis `DONE` has exactly one of non-empty `nodes` or `stage_result`. `workspaces` only on synthesis, follows the set rules of section 7a, must equal `run.intent.workspaces` entry by entry in the same order with `run.intent.step_id` = this step (else `400 INVALID_REQUEST`), and the run must not have workspaces (`409 WORKSPACE_ALREADY_SET`). Node `repository` rules of section 6. `git.branches_delivered` only on synthesis; each `repository` is a workspace of the run and appears once, and `branch` equals the run's integration branch (else `400 INVALID_REQUEST`); the server does not compare `commit` with `integration_head` (A1). MERGE attempts accept only `outcome`, `failure`, `usage`, `workflow_version`, `result_md`, and outcome `DONE`, `FAILED` or `CANCELLED`.

Apply, for a STEP attempt of a non-terminal run:

| Outcome | Effect |
| --- | --- |
| `DONE` | Step `DONE`; `workspaces` inserts one `run_workspaces` row per entry (position = index, `integration_head = base_commit`) and clears `run.intent`, before nodes are added; plan/synthesis rules of section 6; `git.branches_delivered` sets `delivered_commit` of each named repository, sets run `reason: BRANCH_DELIVERED` and records one `BRANCH_DELIVERED` event per entry |
| `NO_OP` | Step `NO_OP` (synthesis: stage `NO_OP`); `git.head_commit` and `git.branches_delivered` apply as for `DONE` |
| `NEEDS_HUMAN` | Step `WAITING_FOR_HITL`; open question number `task.next_question_number++` with `body = result_md` |
| `FAILED` counted (`PROVIDER`, `INVALID_OUTPUT`, `TIMEOUT`, `GIT`, `HARNESS`) or `LEASE_LOST` | `failed_attempts += 1`; below `step_attempts`: step `READY`; else step `FAILED`, stage `FAILED`, run `FAILED` (`STEP_ATTEMPTS_EXHAUSTED`) |
| `FAILED` `NO_ACCESS` | Not counted; insert `(run_id, worker_id)` into `run_worker_exclusions` (the worker cannot reach some repository of the run, so it is excluded from the whole run, MR6); step `READY` |
| `FAILED` `START_COMMIT_MISSING` / `INTEGRATION_DIVERGED` | Not counted; step `FAILED`, run `FAILED` with that cause as reason, whichever repository it concerns |
| `CANCELLED` | Step `CANCELLED` if the run is `CANCELLING`, else `READY` (not counted) |

A `complete` rejected with `400` or `409` (other than replay) leaves the attempt `RUNNING`; the worker then sends `FAILED` `INVALID_OUTPUT` (or stops on `LEASE_LOST`).

For a terminal run, the attempt is recorded and nothing else changes. For a `CANCELLING` run, the attempt is recorded; a `DONE`/`NO_OP` step keeps that status (no nodes, stage transition, question, merge marking, workspaces or delivered branches applied); any other outcome makes the step `CANCELLED`; nothing is counted and readiness does not run. The run ends `CANCELLED`. After applying: readiness, run status refresh, `CANCELLING` → `CANCELLED` when no attempt is running, notifications (section 11). The stored response is returned on replay.

## 9. Cancel and failure fan-out (O3, O5)

- Cancel: run `CANCELLING`, `reason: CANCELLED_BY_USER`; every step not `DONE`/`NO_OP`/`RUNNING` becomes `CANCELLED`; open questions close; if no attempt runs, the run becomes `CANCELLED` at once.
- Heartbeat returns `cancel_requested: true` when the run is `CANCELLING`, `FAILED`, `CANCELLED` or `DONE`.
- When a run becomes `FAILED`, steps not finished become `CANCELLED`; running attempts learn through heartbeat.

## 10. Inputs (O2)

The claim lists, in this order, with `name` = file name under `inputs/`:

| ref | name | When |
| --- | --- | --- |
| `task` | `task.md` | always: task content |
| `transcript` | `transcript.md` | always: every question of the run with its answer, oldest first |
| `stages/<id>` | `stages/<id>.md` | each closed earlier stage: its stored result |
| `plan` | `plan.md` | non-plan steps of a stage whose plan step is `DONE`: plan's `result_md` |
| `deps/<key>` | `deps/<key>.md` | each `depends_on` step; for synthesis, every other `DONE`/`NO_OP` step of the stage; for resolve, the conflicted step |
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

`attempts.md`:

```
# Earlier attempts

- Attempt <i> — <status>[ (<cause>)]: <detail, first 2000 chars, or "-">
```

Empty lists render the heading followed by `_None._`.

## 11. Notifications (X4)

After commit, when the task owner has `notify_webhook_url`: `POST` JSON `{event, task_id, run_id, summary}` with `event` ∈ `QUESTION_OPENED`, `RUN_DONE`, `RUN_FAILED`, `RUN_CANCELLED`. Sent through `waitUntil` on Vercel and fire-and-forget locally; 5 s timeout; no retry. `summary` is at most 500 characters and never contains tokens.

## 12. Idempotency (K9)

`POST /tasks` (optional key) and `POST /tasks/{id}/answers` (required key) store `(user_id, operation, key, request_hash, status, body)`. Same key and hash: return the stored response. Same key, other hash: `409 IDEMPOTENCY_CONFLICT`.

## 13. Locking (S5)

Only transaction-scoped locks. Every mutation of a run locks the run row first (`FOR UPDATE`), then its `run_workspaces` rows, then steps, then attempts. `claim` picks a candidate with `FOR UPDATE SKIP LOCKED` on the run row, so two workers never hold the same run's lock at once. No transaction waits on network I/O except the database.

## 14. Workspace storage (MR10)

Schema version 1 is edited in place for API 2.0 (nothing was released; existing development databases are dropped and migrated again). After the first release, migrations are append-only again (S6).

| Table / column | Content |
| --- | --- |
| `run_workspaces(run_id, repository, position, base_branch, base_commit, integration_branch, integration_head, pending_merge, delivered_commit)` | One row per repository of a run; primary key `(run_id, repository)`, unique `(run_id, position)`. `pending_merge` = `{step_id, head, base}` between `pending-merge` and `merged` (G3). `delivered_commit` set by `git.branches_delivered` (G7). |
| `runs.intent` | `{step_id, recorded_at, workspaces: [...]}`: the latest intent while the run has no `run_workspaces` rows; null afterwards. |
| `runs` | No workspace, integration head, pending merge or delivered branch columns any more. |
| `steps.repository` | The repository a code-writing step changes; references `run_workspaces (run_id, repository)`; null when the step does not write code (or a declared code-writing step in a run without exactly one workspace). |
| `stages.status` | `RUNNING`, `PASS`, `NO_OP`, `FAILED`, `CANCELLED`. |

`RunResult.branches` lists `{repository, branch: integration_branch, commit: delivered_commit}` for every row with `delivered_commit`, ordered by `position`.
