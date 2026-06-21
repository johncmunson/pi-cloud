# Pi Cloud Implementation Plan

This plan is intentionally linear. Each phase should leave the repo in a working, testable state before moving to the next phase.

## Phase 0: Project decisions and baseline conventions

### Tasks

1. Confirm package manager and runtime target.
   - Recommended: Node 24, TypeScript, npm or pnpm.
2. Choose core libraries.
   - Express for HTTP.
   - `zod` for request/config validation.
   - `dockerode` for Docker Engine API.
   - `better-sqlite3` or `sqlite` for SQLite persistence.
   - `pino` for structured logging.
   - `vitest` for tests.
3. Define ID helpers.
   - `agent_<uuid>`.
   - `run_<uuid>`.
4. Define repo layout.

Recommended initial layout:

```txt
.
├── src/
│   ├── api/
│   ├── config/
│   ├── db/
│   ├── docker/
│   ├── pi-rpc/
│   ├── runs/
│   ├── workers/
│   └── index.ts
├── worker/
│   ├── Dockerfile
│   └── pi-cloud-extension/
│       └── index.ts
├── docker-compose.yml
├── Dockerfile
├── package.json
├── tsconfig.json
├── PRD.md
└── PLAN.md
```

### Acceptance checks

- Project structure exists.
- TypeScript compiles.
- `npm test` or equivalent runs, even if only with a placeholder test.

## Phase 1: Scaffold the TypeScript Express control plane

### Tasks

1. Initialize TypeScript project.
2. Add Express server with JSON body parsing.
3. Add health endpoint:

```txt
GET /healthz
```

4. Add centralized error handling.
5. Add request logging.
6. Add config loader from environment variables.
7. Add bearer-token auth middleware.

### Config to support initially

- `PI_CLOUD_API_TOKEN`
- `PI_CLOUD_DATA_DIR`
- `PI_CLOUD_WORKER_IMAGE`
- `PI_CLOUD_CONTAINER_IDLE_TTL_SECONDS`
- `PI_CLOUD_DOCKER_SOCKET`
- `PI_CLOUD_GITHUB_TOKEN`
- `PI_CLOUD_DEFAULT_MODEL`
- `PI_CLOUD_WORKER_MEMORY`
- `PI_CLOUD_WORKER_CPUS`
- `PI_CLOUD_RUN_TIMEOUT_SECONDS`
- `PI_CLOUD_ABORT_GRACE_SECONDS`

### Acceptance checks

- `GET /healthz` returns `200`.
- Protected routes reject missing/invalid bearer tokens.
- Config validation fails fast with clear messages.

## Phase 2: Add SQLite persistence

### Tasks

1. Create SQLite connection management.
2. Add migration mechanism.
3. Create core tables.

Suggested schema:

```sql
CREATE TABLE agents (
  id TEXT PRIMARY KEY,
  name TEXT,
  repo_url TEXT NOT NULL,
  starting_ref TEXT NOT NULL,
  current_branch TEXT,
  last_pushed_commit TEXT,
  worker_image TEXT NOT NULL,
  container_id TEXT,
  session_id TEXT,
  session_file TEXT,
  session_dir TEXT NOT NULL,
  container_idle_ttl_seconds INTEGER NOT NULL,
  latest_run_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE runs (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  status TEXT NOT NULL,
  prompt_text TEXT NOT NULL,
  result_text TEXT,
  error TEXT,
  git_branch TEXT,
  git_commit TEXT,
  git_pushed INTEGER,
  git_reason TEXT,
  duration_ms INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT
);

CREATE TABLE run_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  data_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE worker_containers (
  agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
  container_id TEXT NOT NULL,
  status TEXT NOT NULL,
  last_used_at TEXT NOT NULL,
  expires_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
```

4. Add repositories/data-access functions.
5. Add unit tests for persistence.

### Acceptance checks

- Migrations run automatically.
- Agents/runs/events can be created and queried.
- Event IDs are monotonic and usable as SSE IDs.

## Phase 3: Define API routes and DTO validation

### Tasks

1. Implement route skeletons with validation and placeholder behavior:

```txt
POST   /v1/agents
GET    /v1/agents
GET    /v1/agents/:agentId
DELETE /v1/agents/:agentId
POST   /v1/agents/:agentId/runs
GET    /v1/agents/:agentId/runs
GET    /v1/agents/:agentId/runs/:runId
POST   /v1/agents/:agentId/runs/:runId/cancel
```

2. Create TypeScript types for Agent and Run responses.
3. Implement pagination later if needed; MVP may return newest-first arrays with simple limits.
4. Enforce one-active-run-per-agent at the database/service layer.

### Acceptance checks

- `POST /v1/agents` creates Agent and initial Run records.
- `POST /runs` creates a follow-up Run only when no active run exists.
- Busy Agent returns `409 agent_busy`.
- `GET` endpoints return stored metadata.
- `DELETE` hard-deletes Agent records according to MVP delete semantics.

## Phase 4: Dockerize the control plane

### Tasks

1. Add root `Dockerfile` for the Express API.
2. Add `docker-compose.yml` for local development.
3. Mount:
   - Docker socket into the control plane.
   - data directory into the control plane.
4. Document required env vars in compose comments or `.env.example`.

### Acceptance checks

- Control plane runs locally in Docker.
- It can connect to Docker Engine through `/var/run/docker.sock`.
- SQLite database persists across restarts.

## Phase 5: Build the default worker image

### Tasks

1. Create `worker/Dockerfile` based on Pi's containerization guidance:

```dockerfile
FROM node:24-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends bash ca-certificates git ripgrep \
  && rm -rf /var/lib/apt/lists/*
RUN npm install -g --ignore-scripts @earendil-works/pi-coding-agent@<pinned-version>

WORKDIR /workspace
ENTRYPOINT ["pi"]
```

2. Adjust for Pi Cloud:
   - Include the Pi Cloud core extension files.
   - Ensure command override works, e.g. run containers with `sleep infinity` from Docker create options.
   - Create `/pi-cloud/control`, `/pi-cloud/results`, and `/pi-cloud/sessions` mount points or directories.
3. Pin the Pi version.
4. Add build instructions.

### Acceptance checks

- Worker image builds.
- Running `docker run --rm <worker> --version` or equivalent proves `pi` is installed.
- Container can be started with an overridden command.
- `git`, `bash`, and `rg` are present.

## Phase 6: Implement Docker service with dockerode

### Tasks

1. Instantiate dockerode using configured socket path.
2. Implement image existence/pull helper.
3. Implement worker container creation.
4. Apply labels:

```txt
pi-cloud=true
pi-cloud.agent-id=<agentId>
```

5. Apply resource limits:
   - memory,
   - CPUs,
   - pids limit if configured.
6. Mount persistent state paths.
7. Start container with a neutral long-running command such as `sleep infinity`.
8. Implement container stop/remove.
9. Implement exec helper for setup commands.

### Acceptance checks

- Service can create, inspect, start, exec in, stop, and remove a worker container.
- Containers are labeled and discoverable.
- Resource limit config is applied.

## Phase 7: Implement worker setup and repo checkout

### Tasks

1. Implement `WorkerManager.ensureWorker(agent)`.
2. If the Agent has a live container, reuse it.
3. If not, create a fresh worker container.
4. Clone repo into `/workspace/repo` when absent.
5. Configure Git auth.
   - MVP recommendation: HTTPS token auth.
   - Avoid logging tokenized URLs.
6. Checkout target ref:
   - If `agent.currentBranch` exists, fetch and checkout that branch.
   - Else checkout `startingRef`.
7. Set basic Git identity for commits if needed:
   - `user.name`, e.g. `Pi Cloud`.
   - `user.email`, e.g. `pi-cloud@example.local`.
8. Write current run context before each run:

```txt
/pi-cloud/control/current-run.json
```

### Acceptance checks

- Fresh worker clones repo and checks out `startingRef`.
- Resumed worker checks out existing Agent branch.
- Git token is usable for clone/fetch/push without leaking in logs.
- Current run JSON is written correctly.

## Phase 8: Implement Pi RPC client

### Tasks

1. Implement JSONL parser that splits only on `\n` and strips optional trailing `\r`.
2. Do not use Node `readline` for RPC framing.
3. Start Pi inside worker with `docker exec` from `/workspace/repo`.
4. Launch command similar to:

```bash
pi --mode rpc --session-dir /pi-cloud/sessions -e /path/to/pi-cloud-extension/index.ts
```

5. Add model CLI args when configured.
6. Send RPC commands with IDs and await responses.
7. Handle async events separately from command responses.
8. Implement commands:
   - `get_state`
   - `prompt`
   - `abort`
   - `switch_session`
   - `set_model` if needed
   - `get_session_stats` later if needed
9. Auto-cancel/default-deny `extension_ui_request` dialogs.
10. Surface process exit/errors to the run orchestrator.

### Acceptance checks

- Can start Pi RPC inside a worker.
- Can send `get_state` and parse response.
- Can send a test prompt and receive `agent_start`, streaming updates, and `agent_end`.
- Can abort a running prompt.

## Phase 9: Persist and stream run events

### Tasks

1. Map Pi RPC events to raw stored events.
2. Map Pi RPC events to simplified SSE events:
   - `status`
   - `assistant`
   - `thinking`
   - `tool_call`
   - `result`
   - `error`
   - `done`
3. Store all emitted SSE events in `run_events`.
4. Implement live event pub/sub in process.
5. Implement `GET /stream`.
6. Support replay from `Last-Event-ID` using `run_events.id`.
7. Emit heartbeat events if desired.

### Acceptance checks

- A client can connect to run SSE and observe progress.
- Disconnect/reconnect with `Last-Event-ID` replays missed events.
- Terminal events include final run status and result text.

## Phase 10: Build the Pi Cloud core Git extension

### Tasks

1. Create `worker/pi-cloud-extension/index.ts`.
2. Register `agent_end` handler:

```ts
pi.on("agent_end", async (_event, ctx) => {
  // git finalization
});
```

3. Read `/pi-cloud/control/current-run.json`.
4. Check for Git repo.
5. Check `git status --porcelain`.
6. If no changes:
   - Write `/pi-cloud/results/<runId>.json` with `status: "no_changes"`.
   - Return.
7. Find last assistant text from `ctx.sessionManager.getEntries()` or `event.messages`.
8. Gather Git context:
   - status,
   - diff stat,
   - truncated diff.
9. Generate branch name and commit message using Pi's active model via `@earendil-works/pi-ai` `complete()`.
   - Use `ctx.model`.
   - Use `ctx.modelRegistry.getApiKeyAndHeaders(ctx.model)`.
10. Sanitize branch name.
11. If Agent branch already exists, checkout/use it.
12. Otherwise create new branch:

```txt
pi-cloud/<semantic-name>-<short-id>
```

13. Stage and commit:

```bash
git add -A
git commit -m <subject> [-m <body>]
```

14. Push:

```bash
git push -u origin HEAD
```

15. Write result JSON with branch, commit, pushed status, and message.
16. On failure, write error result JSON and allow the control plane to mark run `ERROR`.

### Acceptance checks

- Extension no-ops cleanly outside a Git repo.
- Extension writes `no_changes` result when no files changed.
- Extension generates semantic branch names.
- Extension commits and pushes changed files.
- Result JSON is machine-readable by the control plane.

## Phase 11: Implement run orchestration

### Tasks

1. Create `RunOrchestrator` service.
2. For each run:
   - Mark run `CREATING`.
   - Ensure worker.
   - Ensure repo checkout.
   - Write current run context.
   - Start or reuse Pi RPC process.
   - Switch to persisted session file if resuming.
   - Send prompt.
   - Mark run `RUNNING` on `agent_start` or after prompt accepted.
   - Wait for `agent_end` and extension result file.
   - Read final assistant text via events or RPC `get_last_assistant_text`.
   - Read Git result JSON.
   - Update Agent branch/commit metadata.
   - Mark run terminal.
   - Schedule TTL cleanup.
3. Ensure initial `POST /v1/agents` enqueues orchestration asynchronously.
4. Ensure follow-up runs do the same.

### Acceptance checks

- End-to-end happy path: API request creates Agent/Run, Pi works, extension pushes, run becomes `FINISHED`.
- Follow-up run reuses active container when available.
- Follow-up run after container removal recreates worker and resumes persisted Pi session.

## Phase 12: Implement TTL cleanup and startup reconciliation

### Tasks

1. Add background sweeper.
2. Track `last_used_at` and `expires_at` in `worker_containers`.
3. If TTL is `0`, remove container immediately after terminal run finalization.
4. If TTL > `0`, remove when expired.
5. On container removal:
   - stop/remove Docker container,
   - clear Agent `container_id`,
   - update worker container row.
6. On control plane startup:
   - list Docker containers by `pi-cloud=true` label,
   - reconcile known containers,
   - remove orphans if safe,
   - mark stale active runs `ERROR` or `UNKNOWN` for MVP.

### Acceptance checks

- Containers are cleaned after TTL.
- TTL `0` removes immediately after run finalization.
- Restart does not leave untracked containers indefinitely.

## Phase 13: Implement cancellation

### Tasks

1. Track active run execution handles in memory.
2. `POST /cancel` sends Pi RPC `abort`.
3. Wait for configured grace period.
4. If still running, stop worker container.
5. Mark run `CANCELLED`.
6. Emit SSE `result` and `done`.
7. Ensure a later follow-up can recreate a container if cancellation stopped it.

### Acceptance checks

- Cancelling a running run transitions it to `CANCELLED`.
- SSE clients receive cancellation result.
- Cancelling terminal runs returns a conflict error.

## Phase 14: Complete API behavior and deletion

### Tasks

1. Complete list/get response shapes.
2. Implement `DELETE /v1/agents/:agentId` fully:
   - cancel active run if necessary,
   - stop/remove container,
   - delete session state,
   - hard-delete Agent, Run, Run Event, and worker metadata rows,
   - do not use an Agent `status` or soft-delete marker for MVP.
3. Add consistent error codes:
   - `agent_not_found`,
   - `run_not_found`,
   - `agent_busy`,
   - `run_not_cancellable`,
   - `unauthorized`,
   - `validation_error`.

### Acceptance checks

- Deleted Agent returns `404 agent_not_found` and cannot accept new runs.
- Deleted Agent state is cleaned up.
- API errors are predictable and documented.

## Phase 15: Testing

### Unit tests

Cover:

- config validation,
- auth middleware,
- ID generation,
- SQLite repositories,
- JSONL parser,
- SSE event replay,
- branch-name sanitization in extension helpers.

### Integration tests

Cover:

- Docker service against local Docker if available,
- worker creation and exec,
- Pi RPC startup with `--no-session` or test session dir,
- API create/list/get flows.

### End-to-end test

Use a disposable GitHub test repo or local bare remote to verify:

1. Create Agent.
2. Pi changes a file.
3. Extension creates branch.
4. Extension commits.
5. Extension pushes.
6. API returns branch/commit.
7. TTL cleanup works.
8. Resume after TTL works.

### Acceptance checks

- Unit test suite passes.
- At least one documented E2E happy path works from a clean checkout.

## Phase 16: Documentation and developer UX

### Tasks

1. Add `README.md` with:
   - project overview,
   - quickstart,
   - configuration,
   - Docker Compose usage,
   - API examples,
   - security warnings.
2. Add `.env.example`.
3. Document default worker image contract.
4. Document custom worker image requirements.
5. Document known MVP limitations.
6. Add curl examples:
   - create Agent,
   - stream Run,
   - get Run,
   - cancel Run,
   - delete Agent.

### Acceptance checks

- A new developer can build and run the POC by following README instructions.
- Security caveats around Docker socket and secrets are explicit.

## Phase 17: MVP demo script

### Tasks

Create a repeatable demo flow:

1. Build control plane image.
2. Build worker image.
3. Start `docker-compose up`.
4. Create an Agent against a test repo:

```bash
curl -X POST http://localhost:3000/v1/agents \
  -H "Authorization: Bearer $PI_CLOUD_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "Add setup docs",
    "prompt": { "text": "Add a short setup section to the README." },
    "repo": { "url": "https://github.com/<owner>/<repo>.git", "startingRef": "main" }
  }'
```

5. Stream the run.
6. Verify branch pushed to GitHub.
7. Create a follow-up run.
8. Demonstrate TTL cleanup and resume.

### Acceptance checks

- Demo works reliably from a clean machine with Docker, GitHub token, and model API key configured.

## Phase 18: Post-MVP backlog

These are not part of the initial proof of concept but should remain visible:

- Archive/unarchive Agent lifecycle.
- PR creation.
- Patch capture for failed/cancelled runs before TTL cleanup.
- Workspace persistence volumes.
- Prompt images.
- Artifacts API.
- MCP support.
- Multi-repo support.
- More robust run recovery after control plane restart.
- Webhooks.
- Richer usage/cost endpoint from Pi session stats.
- Optional worker-side HTTP shim for easier reconnectability.
- Configurable Git policies, such as require tests before commit.
