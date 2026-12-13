# ginkgo-server

Ginkgo v3 server: REST API under `/api/v1` and MCP at `/mcp`, the only owner of PostgreSQL. It is deterministic, has
no LLM, and trusts `ginkgo-worker` (A1). It does no Git work (API 3.0): a worker holds the runs it works on (one
hour, renewed while it works), runs at most two agents at once and one step per run at a time; branches, commits and
pull requests are the agent's business. The contract is in `docs/`
(`openapi.yaml`, `protocol.md`, `mcp.md`); the spec lives in `adrs/harness-sdlc/personal-agentic-software-factory/v3/`.

## Run with docker compose

`compose.yaml` runs PostgreSQL, a one-shot `migrate` service, the server and, with the profile `local`, an nginx
container serving the sibling `../ginkgo-workflows` checkout. Settings come from `.env`.

```sh
cp .env.example .env                       # set POSTGRES_PASSWORD; review the workflow URLs
docker compose --profile local up -d --build   # workflows served from ../ginkgo-workflows on :4300
curl http://localhost:3000/api/v1/meta
```

When the workflows come from GitHub Pages, set `GINKGO_WORKFLOWS_URL` to the Pages URL, leave
`GINKGO_WORKFLOWS_PUBLIC_URL` empty and start without the profile: `docker compose up -d --build`. The `migrate`
service applies `migrations/*.sql` on every `up` before the server starts; the server itself never migrates.

Environment of the server:

| Variable | Meaning |
| --- | --- |
| `DATABASE_URL` | PostgreSQL URL (set by compose) |
| `GINKGO_WORKFLOWS_URL` | Published workflow site the server fetches from; no trailing slash |
| `GINKGO_WORKFLOWS_PUBLIC_URL` | Optional: the same site as workers reach it, returned by `GET /meta` as `workflows_url`; defaults to `GINKGO_WORKFLOWS_URL`. In compose the server reaches `http://workflows`, workers on the host `http://localhost:4300` |
| `GINKGO_SERVER_COMMIT` | Optional: commit reported by `GET /meta` (default `dev`) |
| `GINKGO_MCP_ALLOWED_ORIGINS` | Optional: comma-separated browser origins allowed on `/mcp`; empty allows none |
| `PORT` | Listen port (default 3000) |

## Run from source

Requirements: Node 24+, pnpm 11, a PostgreSQL database, and a published workflow site (`pnpm serve` in
`ginkgo-workflows`, or any static server of the same layout).

```sh
pnpm install
export DATABASE_URL=postgres://ginkgo:ginkgo@127.0.0.1:55434/ginkgo
export GINKGO_WORKFLOWS_URL=http://127.0.0.1:4300   # pnpm serve of ginkgo-workflows; no trailing slash
pnpm migrate      # applies migrations/*.sql; the server never migrates at startup
pnpm dev          # http://localhost:3000 (pnpm start runs the same entry without .env loading)
```

## Create a user and a worker

There is no admin API (X1). Generate a random token, store only its sha256. With docker compose, open the database
with `docker compose exec -T postgres psql -U ginkgo -d ginkgo` (from source: `psql "$DATABASE_URL"`):

```sh
USER_TOKEN="gk_u_$(openssl rand -hex 24)"
WORKER_TOKEN="gk_w_$(openssl rand -hex 24)"
docker compose exec -T postgres psql -U ginkgo -d ginkgo <<SQL
insert into users (name, token_hash) values ('alice', encode(sha256('$USER_TOKEN'::bytea), 'hex'));
insert into workers (user_id, name, token_hash)
  select user_id, 'alice-laptop', encode(sha256('$WORKER_TOKEN'::bytea), 'hex') from users where name = 'alice';
SQL
echo "user token: $USER_TOKEN"; echo "worker token: $WORKER_TOKEN"
```

## Use from an agent client (MCP)

Users hand work to Ginkgo from any MCP-capable agent (Claude Code, Antigravity, Cursor, Codex, …) through `/mcp`
(tools in [docs/mcp.md](docs/mcp.md)), authenticated with their user token. The same agent family can also be a
**worker execution provider**; the user session is the client, the worker pool runs providers (FD1).

```sh
claude mcp add --transport http ginkgo http://localhost:3000/mcp --header "Authorization: Bearer $USER_TOKEN"
```

(or an `mcpServers` entry `{"type": "http", "url": ".../mcp", "headers": {"Authorization": "Bearer ..."}}`). Architect loop:

1. Call `get_breakdown_guide` and classify the brief as S / M / L / XL. For L/XL, propose a task DAG to the user, then
   `create_task` with `depends_on` (and optional `size`) for each node; `start_task` on all of them (dependents stay
   `WAITING_FOR_DEPS` until parents are `DONE`).
2. For a single S/M task: *"Create a Ginkgo task with workflow `developer`: <goal, repository, origin>, then start it."*
   (`create_task`, `start_task`).
3. *"Any open Ginkgo questions?"* — clarify / approach / plan confirmation before the plan gate. Answer them, or
   `"yes all"` to accept every recommendation (`get_task`, `answer_questions`).
4. After confirmation the run continues on its own. *"Show the result"* → `get_run_result` (report, merge danger, branch).

A worker stuck on a run can be released with `release_run`.

Revoke by deleting the row or replacing `token_hash`; deleting a worker row also returns the runs it held to the pool.
Clients send `Authorization: Bearer <token>`; workers also send `X-WORKER-VERSION`. Webhooks are sent in process after
the response (fire-and-forget).
