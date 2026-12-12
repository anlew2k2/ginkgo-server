# ginkgo-server

Ginkgo v3 server: REST API under `/api/v1` and MCP at `/mcp`, the only owner of PostgreSQL. It is deterministic, has
no LLM, and trusts `ginkgo-worker` (A1). The contract is in `docs/` (`openapi.yaml`, `protocol.md`, `mcp.md`); the
spec lives in `adrs/harness-sdlc/personal-agentic-software-factory/v3/`.

## Run locally

Requirements: Node 24+, pnpm 11, a PostgreSQL database, and a published workflow site (`pnpm serve` in
`ginkgo-workflows`, or any static server of the same layout).

```sh
pnpm install
export DATABASE_URL=postgres://ginkgo:ginkgo@127.0.0.1:55434/ginkgo
export GINKGO_WORKFLOWS_URL=http://127.0.0.1:4300   # pnpm serve of ginkgo-workflows; no trailing slash
pnpm migrate      # applies migrations/*.sql; the server never migrates at startup
pnpm dev          # http://localhost:3000 (PORT overrides)
```

Optional: `GINKGO_SERVER_COMMIT` (falls back to `VERCEL_GIT_COMMIT_SHA`, then `dev`) and
`GINKGO_MCP_ALLOWED_ORIGINS` (comma-separated browser origins allowed on `/mcp`; empty allows none).

## Create a user and a worker

There is no admin API (X1). Generate a random token, store only its sha256:

```sh
USER_TOKEN="gk_u_$(openssl rand -hex 24)"
WORKER_TOKEN="gk_w_$(openssl rand -hex 24)"
psql "$DATABASE_URL" <<SQL
insert into users (name, token_hash) values ('alice', encode(sha256('$USER_TOKEN'::bytea), 'hex'));
insert into workers (user_id, name, token_hash)
  select user_id, 'alice-laptop', encode(sha256('$WORKER_TOKEN'::bytea), 'hex') from users where name = 'alice';
SQL
echo "user token: $USER_TOKEN"; echo "worker token: $WORKER_TOKEN"
```

Revoke by deleting the row or replacing `token_hash`. Clients send `Authorization: Bearer <token>`; workers also send
`X-WORKER-VERSION`.

## Deploy (Vercel)

`api/index.ts` exports a web-standard `fetch` handler (Node.js runtime) and `vercel.json` rewrites `/api/v1/*` and
`/mcp` to it. Set `DATABASE_URL`, `GINKGO_WORKFLOWS_URL` and run `pnpm migrate` before each deploy. Webhooks are sent
after the response through `waitUntil` from `@vercel/functions`.
