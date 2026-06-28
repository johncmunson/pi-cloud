# MVP Frontend Plan

## Goal

Add an MVP React frontend, served by the existing Express API, that exposes the backend’s core functionality: agent creation and management, run history, live run streaming, cancellation, results/errors, worker state, and advanced runtime configuration.

## Implementation Plan

Implement the frontend in the following linear phases. Do not start a phase until the prior phase's success criteria are met.

### Phase 1 — Frontend Scaffold, Tooling, and Generated API Types

Work included:

- Add the `frontend/` Vite + React + TypeScript app skeleton.
- Add React Router and TanStack Query dependencies.
- Add `openapi-typescript` generation from `docs/human-authored-docs/openapi.yaml` into `frontend/src/api/openapi.ts`.
- Add pnpm scripts for frontend dev, API generation, client/server typechecking, client/server builds, and combined validation.
- Configure TypeScript and linting so frontend and backend can be checked independently.
- Add a minimal app shell that renders `/connect` and a placeholder protected `/agents` route.

Success criteria:

- A developer can run the frontend dev server and see the React app.
- Generated OpenAPI types are committed and reproducible.
- Frontend and backend typechecking are separate commands, and the combined typecheck runs both.
- No API behavior changes are introduced in this phase.

Test cases:

- `pnpm gen:api` regenerates `frontend/src/api/openapi.ts` without errors.
- `pnpm typecheck:client` passes.
- `pnpm typecheck:server` passes.
- `pnpm build:client` produces static assets.
- Visiting `/connect` in the Vite dev server renders the placeholder connection screen.

### Phase 2 — Production Static Serving and SPA Fallback

Work included:

- Build frontend assets into `dist/public`.
- Update `src/http/app.ts` and `src/server.ts` so Express serves frontend assets in production.
- Add a frontend SPA fallback for frontend routes only.
- Preserve existing behavior for `/healthz` and all `/v1/*` routes.
- Add integration tests for static asset serving and fallback routing.

Success criteria:

- The production Express server can serve the built frontend from `dist/public`.
- Frontend routes such as `/agents` return the SPA entrypoint.
- API and health routes are never swallowed by the SPA fallback.
- Missing API routes continue to return API-style 404 responses, not `index.html`.

Test cases:

- `GET /healthz` returns the existing health response.
- `GET /v1/does-not-exist` does not return the frontend HTML shell.
- `GET /agents` returns the frontend entrypoint in production mode.
- `GET /agents/new` returns the frontend entrypoint in production mode.
- `GET` for an emitted frontend asset returns the asset with an appropriate static-file response.
- `pnpm test -- tests/integration/static-assets.test.ts` passes.

### Phase 3 — Authenticated API Client and Connection Flow

Work included:

- Add `frontend/src/api/client.ts` with a typed fetch wrapper for all MVP endpoints.
- Normalize backend errors into the common frontend shape: `code`, `message`, `phase`, `retryable`, and HTTP status.
- Add token storage using `sessionStorage` by default and `localStorage` when “remember this device” is selected.
- Implement `/connect` with unauthenticated `GET /healthz` status display.
- Validate tokens with `GET /v1/agents`.
- Add protected route handling and a “forget token” action.

Success criteria:

- A user can enter a valid token, pass validation, and access protected routes.
- An invalid token leaves the user on `/connect` with a clear normalized error.
- Refreshing the browser preserves auth according to the selected storage mode.
- Forgetting the token removes it from both browser storage locations and returns the user to `/connect`.

Test cases:

- Health status renders on `/connect` without a token.
- Valid token validation stores the token and redirects to `/agents`.
- Invalid token validation shows the backend error message and status.
- Protected routes redirect to `/connect` when no token is present.
- The API client sends `Authorization: Bearer <token>` for protected endpoints.
- Error normalization handles structured backend errors and unstructured network failures.

### Phase 4 — Agents List and Agent Creation Workflow

Work included:

- Implement `/agents` using `GET /v1/agents`.
- Render agent name/id, repo URL, branch, model, worker state, latest run status, and updated time.
- Add empty, loading, and error states for the agents list.
- Implement `/agents/new` with all MVP creation fields, including env vars/secrets and resource limits.
- Omit empty and undefined fields from the create-agent payload.
- On successful creation, redirect to the new agent detail page or latest run page.

Success criteria:

- A user can view existing agents after connecting.
- A user can create an agent from the browser without hand-writing JSON.
- Empty optional form fields do not produce backend `unsupported_field` errors.
- The agents list updates after successful creation.

Test cases:

- Agents list renders populated, empty, loading, and error states.
- Create-agent form enforces required fields before submission.
- Create-agent payload excludes empty strings, empty optional objects, and undefined values.
- Successful creation redirects to the intended detail or run route.
- Backend validation errors are displayed next to the form or in an error callout.

### Phase 5 — Agent Detail, Follow-Up Runs, and Deletion

Work included:

- Implement `/agents/:agentId` using `GET /v1/agents/:agentId` and `GET /v1/agents/:agentId/runs`.
- Display repo metadata, branch metadata, model, env var names only, runtime config, worker state, hot idle expiry, latest run, and run history.
- Add follow-up prompt submission using `POST /v1/agents/:agentId/runs`.
- Disable follow-up submission while the latest run is `CREATING` or `RUNNING`.
- Add delete-agent flow using `DELETE /v1/agents/:agentId` with explicit confirmation.

Success criteria:

- A user can inspect an agent and its run history from a single page.
- A user can submit a follow-up prompt when the agent is idle.
- Active-run states prevent duplicate submissions in the UI.
- A user can delete an agent intentionally and is returned to `/agents`.

Test cases:

- Agent metadata renders without exposing env var values.
- Run history links navigate to `/agents/:agentId/runs/:runId`.
- Follow-up submit is disabled for `CREATING` and `RUNNING` latest runs.
- Follow-up success invalidates agent/run queries and navigates to the new run when available.
- `agent_busy` and other submit errors are displayed clearly.
- Delete requires confirmation and removes the agent from the list after success.

### Phase 6 — Run Detail, Results, Errors, and Cancellation

Work included:

- Implement `/agents/:agentId/runs/:runId` using `GET /v1/agents/:agentId/runs/:runId`.
- Render current status, original prompt, timeline/status phases, assistant output, final assistant text, thinking events, tool calls, session path, and branch/finalization details.
- Render result metadata including `noChanges`, branch metadata, commit SHA/message, push metadata/URL, and `gitUncertainty`.
- Render structured error metadata including `code`, `message`, `phase`, `retryable`, and HTTP status where available.
- Add JSON details fallback for unknown result fields.
- Add cancel action using `POST /v1/agents/:agentId/runs/:runId/cancel` for active runs.

Success criteria:

- A user can open any run directly by URL and understand its state without live streaming.
- Completed, failed, canceled, and active runs all render useful information.
- A user can cancel an active run and see the updated terminal state after query refresh.
- Unknown backend result fields remain inspectable rather than being silently dropped.

Test cases:

- Completed run renders assistant text and result metadata.
- Failed run renders normalized and structured error metadata.
- Active run shows cancel action; terminal runs do not.
- Cancel success invalidates the run and agent queries.
- Unknown result fields appear in the JSON fallback component.
- Missing or inaccessible runs show an actionable error state.

### Phase 7 — Authenticated Live Run Streaming

Work included:

- Add `frontend/src/api/stream.ts` using `fetch` + `ReadableStream` SSE parsing instead of native `EventSource`.
- Support bearer auth headers, `Last-Event-ID`, reconnect/resume, event deduplication, heartbeat handling, abort cleanup, and close-on-`done`.
- Add `frontend/src/hooks/useRunStream.ts`.
- Integrate live stream events into `/agents/:agentId/runs/:runId`.
- Invalidate agent and run queries when the stream completes.

Success criteria:

- A user watching an active run sees status/output updates without manually refreshing.
- Streaming works with bearer-token authentication.
- Temporary stream interruptions resume without duplicating already-applied events.
- The stream stops cleanly when the run emits `done`, when the user navigates away, or when the request is aborted.

Test cases:

- SSE parser handles chunk boundaries, comments/heartbeats, multiline `data:` fields, `id:`, `event:`, and `retry:` lines.
- Duplicate event IDs are ignored after reconnect.
- `Last-Event-ID` is sent when reconnecting after at least one event.
- `done` closes the stream and invalidates run/agent queries.
- Component unmount aborts the stream request.
- Manual live-run smoke test shows streamed output and final state in the browser.

### Phase 8 — Dockerized Same-Origin Delivery and README Verification

Work included:

- Update `Dockerfile` to use pnpm, build backend and frontend, and include `dist/` plus `dist/public` in the runtime image.
- Remove any Docker dependency on `package-lock.json`.
- Update `README.md` with frontend dev commands, token storage behavior, Docker serving behavior, same-origin production recommendation, and the CORS/proxy note for separate-origin deployments.
- Run the complete validation command set against the final implementation.
- Smoke-test the Docker image as a same-origin deployment serving both API and frontend.

Success criteria:

- The Docker image builds from a clean checkout using pnpm only.
- The container serves `/healthz`, `/v1/*`, frontend assets, and frontend SPA routes from one origin.
- README instructions match the implemented commands and behavior.
- All required validation commands pass before the frontend MVP is considered complete.

Test cases:

- `pnpm gen:api` passes.
- `pnpm typecheck` passes.
- `pnpm lint` passes.
- `pnpm test` passes.
- `pnpm build` passes and produces server output plus `dist/public` frontend assets.
- Docker build succeeds without `package-lock.json`.
- Running the container returns health JSON for `/healthz` and the frontend entrypoint for `/agents`.
- Running the container does not return frontend HTML for `/v1/does-not-exist`.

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
