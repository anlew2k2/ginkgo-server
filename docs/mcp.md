# Ginkgo MCP tools

Endpoint: `/mcp`, Streamable HTTP, stateless (S3). Each request builds a fresh MCP server with `@modelcontextprotocol/server` v2 (`createMcpHandler`). The client sends the same `Authorization: Bearer gk_u_…` header as REST (X1); OAuth is out of scope (X7). The server rejects requests whose `Origin` header is present and not in `GINKGO_MCP_ALLOWED_ORIGINS` (comma-separated; empty means no browser origin is allowed).

Each tool maps to one user operation of `openapi.yaml` (API 3.4) and calls the same handler. Inputs and outputs use the REST field names: a run carries `worker` (`{name}` of the worker holding it, or null: no holder yet, released, hold expired, waiting for an answer, or waiting for task dependencies). A tool returns the REST response body as JSON text in one `text` content item, plus `structuredContent` with the same object. Errors return `isError: true` with the REST `Error` body as JSON text.

Any agent tool (Antigravity, Cursor, Codex, Claude Code, …) may act as the **MCP client** (intake, breakdown, HITL) while the same family can also be an **execution provider** on a worker (FD1). Read `get_breakdown_guide` before splitting a large brief into a `depends_on` DAG (FD2–FD4).

| Tool | REST operation | Input |
| --- | --- | --- |
| `list_workflows` | `GET /workflows` | none |
| `get_breakdown_guide` | `GET /breakdown-guide` | none |
| `create_task` | `POST /tasks` | `content`, `workflow`, `priority?`, `depends_on?`, `size?`, `idempotency_key?` |
| `list_tasks` | `GET /tasks` | `status?`, `limit?`, `cursor?`, `task_ids?` (array of 1 to 32 UUIDs), `depends_on?`, `updated_after?`, `include_question_bodies?` |
| `get_task` | `GET /tasks/{task_id}` | `task_id` |
| `update_task` | `PATCH /tasks/{task_id}` | `task_id`, `content?`, `priority?`, `workflow?`, `depends_on?`, `size?` |
| `start_task` | `POST /tasks/{task_id}/start` | `task_id` |
| `cancel_task` | `POST /tasks/{task_id}/cancel` | `task_id` |
| `answer_questions` | `POST /tasks/{task_id}/answers` | `task_id`, `answers: [{question, text}]`, `idempotency_key` |
| `list_runs` | `GET /tasks/{task_id}/runs` | `task_id` |
| `get_run` | `GET /runs/{run_id}` | `run_id` |
| `get_run_result` | `GET /runs/{run_id}/result` | `run_id` |
| `release_run` | `POST /runs/{run_id}/release` | `run_id`, `reason?` |
| `search_runs` | `GET /runs` | `status?`, `workflow?`, `workflow_version?`, `started_after?`, `started_before?`, `latest_only?`, `status_changed_after?`, `limit?`, `cursor?` |
| `get_run_timeline` | `GET /runs/{run_id}/timeline` | `run_id`, `after?`, `limit?` |
| `get_stage_result` | `GET /runs/{run_id}/stages/{stage_id}/result` | `run_id`, `stage_id` |
| `get_step` | `GET /runs/{run_id}/steps/{step_id}` | `run_id`, `step_id` |
| `get_attempt` | `GET /attempts/{attempt_id}` | `attempt_id` |
| `list_questions` | `GET /tasks/{task_id}/questions` | `task_id`, `run_id?`, `limit?`, `cursor?` |
| `list_workers` | `GET /workers` | none |
| `get_workflow_version` | `GET /workflows/{slug}/versions/{version}` | `slug`, `version` |
| `get_settings` | `GET /settings` | none |
| `update_settings` | `PUT /settings` | the `SettingsUpdate` fields |

`search_runs`, `list_questions` and `list_workers` return their REST bodies; `search_runs` takes `status` as the same comma-separated list of run statuses. The five drill-down tools `get_run_timeline`, `get_stage_result`, `get_step`, `get_attempt` and `get_workflow_version` return the same `NOT_IMPLEMENTED` error as their REST operations (`501`, protocol §14) until the API 3.4 drill-down-reads task builds their handlers; a foreign or missing id still answers `NOT_FOUND`. `get_run` returns the 3.4 `as_of` and `watermark`, and `list_tasks` the 3.4 filters and `as_of`.

`idempotency_key` replaces the `Idempotency-Key` header, which MCP tools cannot set per call. Worker operations have no MCP tool.

Tool descriptions tell the agent that `workflow` is required on `create_task` and that `list_workflows` lists the valid slugs. `get_breakdown_guide` returns the S/M/L/XL rubric and dependency rules. `depends_on` is a list of task ids of the same user (max 32); omit or `[]` for none. Optional `size` is a client label only. `start_task` may leave a run in `WAITING_FOR_DEPS` until every dependency's latest run is `DONE`. The `release_run` description says it returns the run to the worker pool (for a run whose worker is gone) and cancels its running attempt without counting it.
