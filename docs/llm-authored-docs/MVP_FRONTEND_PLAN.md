# MVP Frontend Plan

## Goal

Add an MVP React frontend, served by the existing Express API, that exposes the backend’s core functionality: agent creation and management, run history, live run streaming, cancellation, results/errors, worker state, and advanced runtime configuration.

## 1. Frontend Foundation

- Add a `frontend/` Vite + React app.
- Use React, React Router, TanStack Query, TypeScript, and `openapi-typescript`.
- Add pnpm scripts for:
  - `dev:api`
  - `dev:web`
  - `dev`
  - `gen:api`
  - `build:server`
  - `build:client`
  - `build`
  - `typecheck:server`
  - `typecheck:client`

## 2. Serve Frontend from Express

Modify:

- `src/http/app.ts`
- `src/server.ts`

Plan:

- Build frontend assets into `dist/public`.
- Serve static frontend assets from Express in production.
- Keep API routes untouched:
  - `/v1/*`
  - `/healthz`
- Add SPA fallback for frontend routes only.
- Add tests ensuring frontend fallback does not interfere with API or health endpoints.

## 3. Docker Updates

Modify `Dockerfile` to:

- Use `pnpm`, not npm.
- Build both backend and frontend.
- Include compiled server files in `dist/`.
- Include frontend assets in `dist/public`.
- Remove dependency on `package-lock.json`.

## 4. Typed API Client

Use `docs/human-authored-docs/openapi.yaml` as the source of truth.

Add:

- `frontend/src/api/openapi.ts`
- `frontend/src/api/client.ts`

Supported endpoints:

- `GET /healthz`
- `GET /v1/agents`
- `POST /v1/agents`
- `GET /v1/agents/:agentId`
- `DELETE /v1/agents/:agentId`
- `GET /v1/agents/:agentId/runs`
- `POST /v1/agents/:agentId/runs`
- `GET /v1/agents/:agentId/runs/:runId`
- `GET /v1/agents/:agentId/runs/:runId/stream`
- `POST /v1/agents/:agentId/runs/:runId/cancel`

Normalize backend errors into a common frontend shape:

- `code`
- `message`
- `phase`
- `retryable`
- HTTP status

## 5. Auth Flow

Add `/connect`.

MVP behavior:

- User enters API token.
- Store token in `sessionStorage` by default.
- Optional “remember this device” stores it in `localStorage`.
- Show API health/status using unauthenticated `GET /healthz`, so the frontend visibly exercises the health endpoint.
- Validate token with `GET /v1/agents`.
- Add “forget token” action.

Important note:

- This is acceptable for a self-hosted MVP.
- It is not production-grade browser auth for a multi-user hosted app.

## 6. Routing

Routes:

- `/` → redirect to `/agents`
- `/connect`
- `/agents`
- `/agents/new`
- `/agents/:agentId`
- `/agents/:agentId/runs/:runId`

Add protected route handling for pages requiring a token.

## 7. Screens

### Agents List

Route:

- `/agents`

Show:

- Agent name/id
- Repo URL
- Branch
- Model
- Worker state
- Latest run status
- Updated time

Include an empty state linking to agent creation.

### Create Agent

Route:

- `/agents/new`

Fields:

- Name
- Repo URL
- Starting ref
- Initial prompt
- Model
- Branch name
- Env vars/secrets
- Setup command
- Worker image
- Resource limits:
  - `cpus`
  - `memoryMiB`
  - `pids`
  - `runTimeoutSeconds`
  - `containerIdleTtlSeconds`

Important:

- Omit empty/undefined fields to avoid backend `unsupported_field` errors.
- On success, redirect to the new agent or latest run.

### Agent Detail

Route:

- `/agents/:agentId`

Show:

- Repo metadata
- Branch metadata
- Model
- Env var names only
- Runtime config
- Worker state
- Hot idle expiry
- Latest run
- Run history

Actions:

- Submit follow-up prompt.
- Delete agent with confirmation.

Disable follow-up while latest run is:

- `CREATING`
- `RUNNING`

### Run Detail / Live Stream

Route:

- `/agents/:agentId/runs/:runId`

Show:

- Current run status
- Original prompt text
- Timeline/status phases
- Assistant output and final assistant text
- Thinking events, if present
- Tool calls
- Result metadata, including `noChanges`, branch metadata, commit SHA/message, push metadata/URL, and `gitUncertainty`
- Structured error metadata, including `code`, `message`, `phase`, `retryable`, and HTTP status where available
- Session path
- Branch/finalization details

Actions:

- Cancel active run.

On stream completion:

- Invalidate agent and run queries.

## 8. Streaming

Do not use native `EventSource`, because it cannot send bearer auth headers.

Add:

- `frontend/src/api/stream.ts`
- `frontend/src/hooks/useRunStream.ts`

Use `fetch` + `ReadableStream` with SSE parsing.

Support:

- `Authorization` header
- `Last-Event-ID`
- reconnect/resume
- event deduplication
- heartbeat handling
- close on `done`

## 9. Shared UI Components

Add reusable components for:

- Layout/nav
- Status badges
- Worker state badges
- Error callouts
- Loading states
- Empty states
- Run timeline
- JSON details fallback for unknown result fields

Use lightweight CSS rather than a heavy UI framework.

## 10. Testing

Add coverage for:

- Static asset serving
- SPA fallback routing
- `/healthz`
- `/v1/*`
- SSE parser, if practical

Validation commands:

- `pnpm gen:api`
- `pnpm typecheck`
- `pnpm lint`
- `pnpm test`
- `pnpm build`

## 11. Documentation

Update `README.md` with:

- Frontend dev commands
- Token entry behavior
- Docker serving behavior
- Same-origin production recommendation
- Note that separate-origin frontend deployment requires CORS or a proxy

## Main Files to Modify

- `package.json`
- `pnpm-lock.yaml`
- `Dockerfile`
- `src/http/app.ts`
- `src/server.ts`
- `eslint.config.js`
- `README.md`

## New Files to Add

- `frontend/index.html`
- `frontend/vite.config.ts`
- `frontend/tsconfig.json`
- `frontend/src/main.tsx`
- `frontend/src/App.tsx`
- `frontend/src/styles.css`
- `frontend/src/api/openapi.ts`
- `frontend/src/api/client.ts`
- `frontend/src/api/stream.ts`
- `frontend/src/auth/AuthProvider.tsx`
- `frontend/src/router.tsx`
- `frontend/src/pages/ConnectPage.tsx`
- `frontend/src/pages/AgentsPage.tsx`
- `frontend/src/pages/NewAgentPage.tsx`
- `frontend/src/pages/AgentDetailPage.tsx`
- `frontend/src/pages/RunDetailPage.tsx`
- `frontend/src/hooks/useRunStream.ts`
- `frontend/src/utils/format.ts`
- `frontend/src/components/*`
- `tests/integration/static-assets.test.ts`

## Key Risks

- Browser token storage is MVP-only and not production-grade multi-user auth.
- Native `EventSource` cannot be used with bearer auth headers.
- No CORS support means same-origin deployment or Vite proxy is preferred.
- Backend does not expose model/resource defaults, so frontend must rely on backend validation.
- Env var values are create-only and should not appear editable/viewable.
- Only one active run per agent; frontend must handle `agent_busy` race conditions.
- OpenAPI may not fully cover SSE payloads, so local stream event types may be needed.
