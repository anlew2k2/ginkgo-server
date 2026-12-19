# ginkgo-server

Ginkgo v3 server (Phase 2): REST `/api/v1` + MCP `/mcp`, sole owner of PostgreSQL, deterministic, trusts the worker.
Contract (fixed, owned by the orchestrator, do not edit): `docs/openapi.yaml`, `docs/protocol.md`, `docs/mcp.md`. Spec:
`adrs/harness-sdlc/personal-agentic-software-factory/v3/` (`server.md`, `operations.md`, `workflows.md`,
`decisions.md`, `scope.md`). The spec wins over protocol.md; the contract wins over code comments.

## Commands

| Purpose | Command |
| --- | --- |
| Install | `pnpm install --frozen-lockfile` |
| All local checks | `pnpm check` (typecheck, oxlint type-aware, format check, 512-line size check, import layering, generated-schema drift, unit tests) |
| Format | `pnpm format` (Prettier (`.prettierrc.json`, width 160), `.ts` files only); `pnpm format:check` in `check` |
| All tests | `pnpm test` (unit + integration; needs PostgreSQL, see below) |
| Unit tests | `pnpm test:unit` (`src/**/*.test.ts`, no database) |
| Migrate | `pnpm migrate` (needs `DATABASE_URL`) |
| Dev server | `pnpm dev` (needs `DATABASE_URL`, `GINKGO_WORKFLOWS_URL`; `PORT` defaults to 3000; loads `.env`) |
| Deploy | `cp .env.example .env`, then `docker compose --profile local up -d --build` (local workflows from `../ginkgo-workflows`) or `docker compose up -d --build` (workflows from GitHub Pages); the `migrate` service migrates on every `up` |
| Build | `pnpm build` (`tsc` to `dist/`, relative `.ts` imports rewritten to `.js`) |
| Regenerate request schemas | `pnpm gen:schemas` after the contract changes (`pnpm check:schemas` fails on drift) |

Integration tests create and drop one database per test file on `GINKGO_TEST_DATABASE_URL` (default
`postgres://ginkgo:ginkgo@127.0.0.1:55434/ginkgo`, container `ginkgo-v3-pg`, superuser). They serve
`test/fixtures/workflows/` with a local static HTTP server. Every REST response a test makes is validated against
`docs/openapi.yaml` (`test/helpers/contract.ts`), including error bodies and status codes.

## Layout

Layers point downward only; `scripts/check-imports.ts` enforces directions and the absence of runtime cycles.

| Path | Owns | May import |
| --- | --- | --- |
| `src/app.ts`, `src/dev.ts` | Composition root and the `node:http` server (the entry of `pnpm dev`, `pnpm start` and the docker image) | everything |
| `src/transports/rest/` | Routes, body cap (413), auth headers, HTTP mapping | contract, handlers, domain, lib |
| `src/transports/mcp/` | MCP tools (`@modelcontextprotocol/server` v2, `createMcpHandler`, stateless), Origin check | contract, handlers, domain, lib |
| `src/transports/contract/` | Request validation with the contract's JSON Schemas (ajv 2020), typed decoders, error responses | domain, lib |
| `src/handlers/` | Business operations shared by both transports; `handlers/engine/` holds claim (run holding, one step per run), complete, release, heartbeat, inputs, lease expiry and run-state transitions | repositories, config, domain, lib |
| `src/repositories/` | The only SQL; row decoders (`rows.ts`), migrations runner | config, domain, lib |
| `src/config/` | Environment, operational constants, settings defaults | domain, lib |
| `src/domain/` | Vocabulary, errors, workflow formats and hash, readiness, inputs rendering, completion shape rules | lib |
| `src/lib/` | Decoders, hashing, webhook sender | — |
| `migrations/` | `NNN_name.sql`, one transaction per version; bump `EXPECTED_SCHEMA_VERSION` with each new file | |

## Rules

- TypeScript strict, ESM, run by Node type stripping: no enums, namespaces or parameter properties; `import type`;
  relative imports end in `.ts`. No `any` in `src/`; decode every external value (rows, YAML, HTTP) with
  `src/lib/decode.ts` or the contract decoders. Wrap errors with `{ cause }`. Never log tokens or request bodies.
- Files at most 512 lines. Pin exact dependency versions.
- Transactions: only transaction-scoped locks and settings. Every run mutation locks the run row first
  (`lockRun`), then steps and attempts. Claims lock the worker row first (one claim per worker at a time), then pick
  runs with `FOR UPDATE SKIP LOCKED`, so plain reads must not lock run rows (input reads check the lease lock-free and lock only to expire a lapsed one). No transaction waits on
  network I/O: the workflow site is read before the transaction, webhooks after commit (`handlers/notifications.ts`).
- Use database time (`clock_timestamp()`) for leases. Lease and hold expiry are lazy (claim, attempt endpoints, reads).
- The server does no Git work and stores no repository, branch or commit (NG2). A worker may hold many runs
  (`runs.worker_id`, a 1-hour hold renewed by its claim, heartbeat and complete, NG8, NG9); the server sets no limit on
  a worker's concurrent attempts (its `worker.max_agents` is the only one); a run has at most one RUNNING attempt (NG3,
  unique index). A worker release with `keep_hold` (API 3.5) keeps the hold until it lapses.
- Status changes follow the state machines of protocol §3; a database trigger (migration 003) rejects any other, so a
  new transition needs the trigger amended in a new migration.
- Counted failures (API 3.5): `INVALID_OUTPUT`/`TIMEOUT` against `step_attempts`, `PROVIDER`/`HARNESS`/lapsed lease
  against `infra_attempts`. Resume (protocol §15) creates a new run; never reopen a terminal run.
- Errors that must still commit (a lapsed lease answers 409 after recording `LEASE_LOST`) go through
  `handlers/transaction.ts` (`committedError`); anything thrown rolls the transaction back.
- `transitions` rows are written by triggers; `inTransaction(sql, cause, fn)` records the cause.
- Never migrate at startup; requests answer 503 `SCHEMA_MISMATCH` while the schema version differs.
- Tests use real PostgreSQL and real HTTP servers; no mocks of the database.
