# Ginkgo MCP tools

Endpoint: `/mcp`, Streamable HTTP, stateless (S3). Each request builds a fresh MCP server with `@modelcontextprotocol/server` v2 (`createMcpHandler`). The client sends the same `Authorization: Bearer gk_u_…` header as REST (X1); OAuth is out of scope (X7). The server rejects requests whose `Origin` header is present and not in `GINKGO_MCP_ALLOWED_ORIGINS` (comma-separated; empty means no browser origin is allowed).

Each tool maps to one user operation of `openapi.yaml` (API 3.0) and calls the same handler. Inputs and outputs use the REST field names: a run carries `worker` (`{name}` of the worker holding it, or null: no holder yet, released, hold expired, or waiting for an answer). A tool returns the REST response body as JSON text in one `text` content item, plus `structuredContent` with the same object. Errors return `isError: true` with the REST `Error` body as JSON text.

| Tool | REST operation | Input |
| --- | --- | --- |
| `list_workflows` | `GET /workflows` | none |
| `create_task` | `POST /tasks` | `content`, `workflow`, `priority?`, `idempotency_key?` |
| `list_tasks` | `GET /tasks` | `status?`, `limit?`, `cursor?` |
| `get_task` | `GET /tasks/{task_id}` | `task_id` |
| `update_task` | `PATCH /tasks/{task_id}` | `task_id`, `content?`, `priority?`, `workflow?` |
| `start_task` | `POST /tasks/{task_id}/start` | `task_id` |
| `cancel_task` | `POST /tasks/{task_id}/cancel` | `task_id` |
| `answer_questions` | `POST /tasks/{task_id}/answers` | `task_id`, `answers: [{question, text}]`, `idempotency_key` |
| `list_runs` | `GET /tasks/{task_id}/runs` | `task_id` |
| `get_run` | `GET /runs/{run_id}` | `run_id` |
| `get_run_result` | `GET /runs/{run_id}/result` | `run_id` |
| `release_run` | `POST /runs/{run_id}/release` | `run_id`, `reason?` |
| `get_settings` | `GET /settings` | none |
| `update_settings` | `PUT /settings` | the `SettingsUpdate` fields |

`idempotency_key` replaces the `Idempotency-Key` header, which MCP tools cannot set per call. Worker operations have no MCP tool.

Tool descriptions tell the agent that `workflow` is required on `create_task` and that `list_workflows` lists the valid slugs. The `release_run` description says it returns the run to the worker pool (for a run whose worker is gone) and cancels its running attempt without counting it.
