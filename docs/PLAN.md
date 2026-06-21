# Pi Cloud Implementation Plan

Status: Draft v0  
Last updated: 2026-06-21

## 1. Implementation overview

Build Pi Cloud as a TypeScript monorepo-style application with two main deployable pieces:

1. **Control plane**: Dockerized Express API using SQLite and dockerode.
2. **Worker image**: Minimal Pi-ready Docker image with the Pi Cloud Git lifecycle extension bundled in.

The v0 architecture intentionally keeps orchestration in the control plane and coding/Git finalization inside Pi.

## 2. Proposed repository layout

```text
.
├── Dockerfile                  # Control plane image
├── docker-compose.yml          # Local/self-hosted deployment
├── package.json
├── tsconfig.json
├── docs
│   ├── PRD.md
│   └── PLAN.md
├── src
│   ├── server.ts               # Express bootstrap
│   ├── app.ts                  # Express app/routes/middleware
│   ├── config.ts               # Env parsing
│   ├── errors.ts               # API errors
│   ├── ids.ts                  # agent_/run_ IDs
│   ├── db
│   │   ├── index.ts
│   │   ├── migrations.ts
│   │   ├── schema.sql
│   │   └── repositories.ts
│   ├── api
│   │   ├── auth.ts
│   │   ├── agents.ts
│   │   ├── runs.ts
│   │   └── sse.ts
│   ├── services
│   │   ├── crypto.ts           # Env var encryption
│   │   ├── docker-service.ts   # dockerode wrapper
│   │   ├── worker-manager.ts   # create/reuse/cleanup workers
│   │   ├── pi-rpc-client.ts    # JSONL RPC client
│   │   ├── run-orchestrator.ts # run lifecycle
│   │   ├── event-store.ts      # persisted SSE events
│   │   ├── git-auth.ts         # askpass/credential setup
│   │   └── sweeper.ts          # TTL cleanup
│   └── types
│       ├── api.ts
│       ├── db.ts
│       ├── rpc.ts
│       └── control-files.ts
└── worker
    ├── Dockerfile
    └── extensions
        └── pi-cloud-git-lifecycle.ts
```

## 3. Technology choices

| Area              | Choice                                                      |
| ----------------- | ----------------------------------------------------------- |
| Language          | TypeScript                                                  |
| API               | Express                                                     |
| Validation        | Zod or TypeBox                                              |
| Docker API        | dockerode                                                   |
| Persistence       | SQLite                                                      |
| IDs               | `crypto.randomUUID()` with `agent_` / `run_` prefixes       |
| Streaming         | Server-Sent Events                                          |
| Pi integration    | `pi --mode rpc` over stdin/stdout JSONL                     |
| Worker image base | `node:24-bookworm-slim`                                     |
| Pi install        | pinned `@earendil-works/pi-coding-agent` global npm install |

SQLite library can be selected during implementation. `better-sqlite3` is a good simple default if native package installation is acceptable in the control-plane image.

## 4. Configuration

### 4.1 Required environment variables

```text
PI_CLOUD_API_TOKEN=...
PI_CLOUD_ENCRYPTION_KEY=...       # 32-byte base64 key for AES-256-GCM
```

### 4.2 Common optional environment variables

```text
PORT=3000
PI_CLOUD_DATABASE_PATH=/data/db/pi-cloud.sqlite
PI_CLOUD_DATA_DIR=/data/agents
PI_CLOUD_DEFAULT_WORKER_IMAGE=pi-cloud-worker:latest
PI_CLOUD_CONTAINER_IDLE_TTL_SECONDS=900
PI_CLOUD_RUN_TIMEOUT_SECONDS=3600
PI_CLOUD_CANCEL_GRACE_SECONDS=15
PI_CLOUD_DOCKER_SOCKET=/var/run/docker.sock
PI_CLOUD_GIT_USER_NAME=Pi Cloud
PI_CLOUD_GIT_USER_EMAIL=pi-cloud@example.local
GITHUB_TOKEN=...
```

### 4.3 Worker resource defaults

```text
PI_CLOUD_WORKER_MEMORY=4g
PI_CLOUD_WORKER_CPUS=2
PI_CLOUD_WORKER_PIDS_LIMIT=1024
PI_CLOUD_WORKER_NETWORK_MODE=bridge
```

### 4.4 Model/provider env vars

Provider API keys can be set globally on the control plane or per agent through encrypted `envVars`.

Examples:

```text
ANTHROPIC_API_KEY=...
OPENAI_API_KEY=...
GOOGLE_API_KEY=...
```

When a worker starts, global provider env vars and decrypted agent env vars are injected into the worker environment. Agent env vars override global env vars with the same name.

## 5. SQLite schema

### 5.1 `agents`

Suggested columns:

```sql
CREATE TABLE agents (
  id TEXT PRIMARY KEY,
  name TEXT,
  repo_url TEXT NOT NULL,
  starting_ref TEXT,
  branch TEXT,
  worker_image TEXT,
  container_idle_ttl_seconds INTEGER NOT NULL,
  run_timeout_seconds INTEGER,
  resource_limits_json TEXT,
  session_file TEXT,
  latest_run_id TEXT,
  container_id TEXT,
  last_active_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
```

Notes:

- No `status` column.
- `branch` is nullable until first dirty successful push.
- `container_id` is runtime metadata, not agent lifecycle state.

### 5.2 `agent_env_vars`

```sql
CREATE TABLE agent_env_vars (
  agent_id TEXT NOT NULL,
  name TEXT NOT NULL,
  encrypted_value TEXT NOT NULL,
  iv TEXT NOT NULL,
  auth_tag TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (agent_id, name),
  FOREIGN KEY (agent_id) REFERENCES agents(id) ON DELETE CASCADE
);
```

### 5.3 `runs`

```sql
CREATE TABLE runs (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  status TEXT NOT NULL,
  prompt_text TEXT NOT NULL,
  result_text TEXT,
  error_code TEXT,
  error_message TEXT,
  git_pushed INTEGER,
  git_branch TEXT,
  git_commit_sha TEXT,
  git_commit_message TEXT,
  duration_ms INTEGER,
  started_at TEXT,
  completed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (agent_id) REFERENCES agents(id) ON DELETE CASCADE
);
```

### 5.4 `run_events`

```sql
CREATE TABLE run_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  data_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE CASCADE
);

CREATE INDEX run_events_run_id_id_idx ON run_events(run_id, id);
```

The integer `id` is used as the SSE event ID.

## 6. API implementation

### 6.1 Middleware

Implement:

- JSON body parsing.
- Request ID logging.
- Bearer token auth.
- Zod/TypeBox validation.
- Consistent error envelope.

Suggested error envelope:

```json
{
  "error": {
    "code": "agent_not_found",
    "message": "Agent not found"
  }
}
```

### 6.2 Routes

Implement these routes:

```text
POST   /v1/agents
GET    /v1/agents
GET    /v1/agents/:agentId
DELETE /v1/agents/:agentId

POST   /v1/agents/:agentId/runs
GET    /v1/agents/:agentId/runs
GET    /v1/agents/:agentId/runs/:runId
GET    /v1/agents/:agentId/runs/:runId/stream
POST   /v1/agents/:agentId/runs/:runId/cancel
```

### 6.3 Route behavior

#### `POST /v1/agents`

1. Validate request.
2. Generate `agent_<uuid>` and `run_<uuid>`.
3. Encrypt and persist `envVars`.
4. Create agent row with `branch = null`.
5. Create initial run with `CREATING`.
6. Start run asynchronously.
7. Return agent and run immediately.

#### `POST /v1/agents/:agentId/runs`

1. Ensure agent exists.
2. Ensure no active run exists for agent.
3. Generate run ID.
4. Create run with `CREATING`.
5. Update `agents.latest_run_id`.
6. Start run asynchronously.
7. Return run immediately.

#### `DELETE /v1/agents/:agentId`

1. Ensure agent exists.
2. If active run exists, abort/cancel it.
3. Stop/remove live container if present.
4. Remove agent data directory.
5. Delete agent row; cascades env vars, runs, and events.
6. Return `{ "id": "agent_..." }`.

Remote GitHub branches and commits are not deleted.

## 7. Worker image implementation

Start from Pi's Docker guidance and adapt it for control-plane-managed execution.

Suggested `worker/Dockerfile`:

```dockerfile
FROM node:24-bookworm-slim

ARG PI_VERSION=0.79.9

RUN apt-get update \
  && apt-get install -y --no-install-recommends bash ca-certificates git ripgrep \
  && rm -rf /var/lib/apt/lists/*

RUN npm install -g --ignore-scripts @earendil-works/pi-coding-agent@${PI_VERSION}

COPY extensions /opt/pi-cloud/extensions

WORKDIR /workspace
CMD ["sleep", "infinity"]
```

The control plane should override command/entrypoint if needed and then start Pi with `docker exec`.

## 8. Worker container lifecycle

### 8.1 Create/reuse worker

`WorkerManager.ensureWorker(agent)` should:

1. Check whether `agents.container_id` exists and container is running.
2. If yes, reuse it.
3. If missing/stopped/deleted, create a fresh container.
4. Apply labels:
   - `pi-cloud=true`
   - `pi-cloud.agent-id=<agentId>`
5. Mount agent data paths:
   - host agent session dir -> `/pi-cloud/sessions`
   - host control dir -> `/pi-cloud/control`
   - host results dir -> `/pi-cloud/results`
6. Inject environment variables:
   - global provider/Git env vars
   - decrypted agent env vars
   - Pi Cloud env vars
7. Apply resource limits.
8. Start container.
9. Persist `container_id`.

### 8.2 Setup workspace

For each run, before starting/sending prompt:

1. Ensure `/workspace` exists.
2. If `/workspace/repo/.git` does not exist, clone `repo_url` into `/workspace/repo`.
3. Configure Git user name/email.
4. Configure Git auth using askpass.
5. Fetch remote refs.
6. Checkout:
   - `agent.branch` if present.
   - Otherwise `starting_ref` if provided.
   - Otherwise remote default branch.
7. Reset/clean policy:
   - For v0, only do destructive cleanup when a fresh clone is used.
   - Avoid destroying uncommitted changes in a still-live worker from a failed/cancelled run.

### 8.3 Start Pi RPC

Use `docker exec` in `/workspace/repo`:

```text
pi \
  --mode rpc \
  --session-dir /pi-cloud/sessions \
  --name <agent-name> \
  -e /opt/pi-cloud/extensions/pi-cloud-git-lifecycle.ts \
  [--model <model-pattern>]
```

Implementation notes:

- Use dockerode `container.exec()`.
- Use `exec.start({ hijack: true, stdin: true })` when stdin is needed.
- Implement strict JSONL parsing over stdout using LF only.
- Do not use Node `readline` for Pi RPC protocol parsing.
- On first session, send `get_state` and persist `sessionFile`.
- On resume with an existing `sessionFile`, send `switch_session` after Pi starts.

## 9. Pi RPC client

Implement `PiRpcClient` with:

- `send(command): Promise<response>` correlated by `id`.
- `prompt(message)`.
- `abort()`.
- `getState()`.
- `switchSession(path)`.
- Event emitter for Pi events.
- Process/stream close detection.
- Timeout handling.

JSONL parsing requirements from Pi RPC docs:

- Split records on `\n` only.
- Strip trailing `\r`.
- Do not split on Unicode separators.
- Parse each line as JSON.

Map Pi events to persisted run events:

| Pi RPC event                    | Stored/SSE event                                             |
| ------------------------------- | ------------------------------------------------------------ |
| `agent_start`                   | `status` RUNNING                                             |
| `message_update` text delta     | `assistant`                                                  |
| `message_update` thinking delta | `thinking`                                                   |
| `tool_execution_start`          | `tool_call` running                                          |
| `tool_execution_end`            | `tool_call` completed                                        |
| `agent_end`                     | internal signal; wait for result file before terminal result |
| RPC/process error               | `error`                                                      |

Keep raw Pi events available internally if useful, but expose simplified SSE events for v0.

## 10. Run orchestration

Implement `RunOrchestrator.startRun(agentId, runId)`.

### 10.1 Happy path

1. Load agent and run.
2. Mark run `CREATING`.
3. Decrypt env vars.
4. Ensure worker container.
5. Setup workspace and checkout correct branch/ref.
6. Write `current_run.json`.
7. Start or reuse Pi RPC session.
8. If DB has `session_file`, `switch_session` to it.
9. Else `get_state` after startup and persist new `session_file`.
10. Persist `status` SSE event.
11. Mark run `RUNNING`.
12. Send Pi `prompt` RPC command.
13. Stream/persist events while Pi runs.
14. Wait for Pi `agent_end` and Git lifecycle result file.
15. Read and validate result file.
16. Update agent branch if result has branch.
17. Update run terminal fields.
18. Persist terminal `result` SSE event and `done`.
19. Schedule TTL cleanup.

### 10.2 Result file timeout

After `agent_end`, wait a short configurable period for the extension result file.

If missing:

- Mark run `ERROR` with `pi_cloud_git_result_missing`.
- Persist `error` and `done` SSE events.

### 10.3 Run cancellation

On `POST /cancel`:

1. Verify run is active.
2. Send Pi RPC `abort`.
3. Wait `PI_CLOUD_CANCEL_GRACE_SECONDS`.
4. If still active, stop container.
5. Mark run `CANCELLED`.
6. Persist `result` SSE event with cancelled status and `done`.
7. Schedule TTL cleanup, usually immediate or normal TTL depending config.

## 11. `current_run.json` implementation

Before every run, write:

```json
{
  "schemaVersion": 1,
  "agentId": "agent_...",
  "runId": "run_...",
  "repo": {
    "url": "https://github.com/acme/example",
    "startingRef": "main",
    "savedBranch": "pi-cloud/existing-branch-a1b2c3"
  },
  "branch": {
    "createIfDirty": true,
    "prefix": "pi-cloud"
  },
  "resultFile": "/pi-cloud/results/run_....json",
  "createdAt": "2026-06-21T00:00:00.000Z"
}
```

Important:

- Rewrite this file before every run.
- Use atomic write: write temp file then rename.
- Include saved branch if present.
- Include result file path for the extension.

## 12. Git lifecycle extension implementation

Implement `worker/extensions/pi-cloud-git-lifecycle.ts`.

### 12.1 Extension algorithm

On `agent_end`:

1. Read `PI_CLOUD_CONTROL_FILE` or default `/pi-cloud/control/current_run.json`.
2. Verify current directory is a Git repo.
3. Run `git status --porcelain`.
4. If clean:
   - write result `{ status: "no_changes" }`.
   - return.
5. Read last assistant text from `ctx.sessionManager.getEntries()`.
6. Read compact Git context:
   - `git diff --stat`
   - optionally truncated `git diff --cached` / `git diff`
7. Determine branch:
   - If `control.repo.savedBranch` exists, use it.
   - Else generate semantic name using LLM.
   - On generation failure, fallback to `run-<shortRunId>`.
   - Sanitize and prefix with `pi-cloud/`.
   - Append short suffix.
   - `git checkout -b <branch>`.
8. Generate commit message using LLM.
9. On generation failure, fallback to `pi-cloud: apply changes for <runId>`.
10. `git add -A`.
11. `git commit` with subject/body.
12. `git rev-parse HEAD`.
13. `git push -u origin HEAD`.
14. Write pushed result JSON.

### 12.2 LLM generation pattern

Use `@earendil-works/pi-ai` `complete()` similarly to Pi extension examples.

Pseudo-code:

```ts
const auth = await ctx.modelRegistry.getApiKeyAndHeaders(ctx.model!);
const response = await complete(
  ctx.model!,
  { systemPrompt, messages: [userMessage] },
  { apiKey: auth.apiKey, headers: auth.headers, signal: ctx.signal },
);
```

If `ctx.model` is missing or auth fails, use fallback names.

### 12.3 Branch sanitizer

Rules:

- Lowercase.
- Replace spaces and invalid characters with `-`.
- Collapse repeated `-`.
- Trim leading/trailing separators.
- Limit semantic portion length.
- Prefix with `pi-cloud/`.
- Append short run/agent suffix.

Example:

```text
pi-cloud/add-readme-setup-a1b2c3
```

### 12.4 Result write safety

The extension should:

- Create parent result directory if needed.
- Write temp result file.
- Rename into place atomically.
- Always write an error result if Git finalization fails.

## 13. SSE implementation

### 13.1 Event store

Every externally visible event is inserted into `run_events`.

Example row:

```json
{
  "event_type": "assistant",
  "data_json": "{\"text\":\"I'll update the README.\"}"
}
```

### 13.2 Stream behavior

`GET /stream` should:

1. Validate run exists.
2. Read `Last-Event-ID` if provided.
3. Replay stored events after that ID, or all events if omitted.
4. Subscribe to in-memory live event bus for new events.
5. Send heartbeats periodically.
6. End after terminal `done` event.

### 13.3 SSE frame format

```text
id: 123
event: assistant
data: {"text":"hello"}

```

## 14. Container TTL sweeper

Implement a background sweeper.

### 14.1 Scheduling

When a run reaches terminal state:

- Update `agents.last_active_at`.
- If TTL is `0`, stop/remove container immediately.
- Else leave the container running until idle time exceeds TTL.

### 14.2 Sweep loop

Every N seconds:

1. Find agents with `container_id` set.
2. Skip agents with active runs.
3. Compare `last_active_at` with `container_idle_ttl_seconds`.
4. Stop/remove expired containers.
5. Clear `agents.container_id`.

## 15. Startup reconciliation

On control plane startup:

1. Run DB migrations.
2. Find runs with `CREATING` or `RUNNING`.
3. Mark them `ERROR` with code `control_plane_restarted`.
4. Emit/persist terminal events if appropriate.
5. List Docker containers with label `pi-cloud=true`.
6. Remove containers whose agent no longer exists.
7. For containers whose agent exists, inspect and update `container_id` or clear stale values.

Active-run recovery is out of scope for v0.

## 16. Docker Compose

Provide local deployment similar to:

```yaml
services:
  pi-cloud:
    build: .
    ports:
      - "3000:3000"
    environment:
      PI_CLOUD_API_TOKEN: ${PI_CLOUD_API_TOKEN}
      PI_CLOUD_ENCRYPTION_KEY: ${PI_CLOUD_ENCRYPTION_KEY}
      PI_CLOUD_DEFAULT_WORKER_IMAGE: pi-cloud-worker:latest
      GITHUB_TOKEN: ${GITHUB_TOKEN:-}
      ANTHROPIC_API_KEY: ${ANTHROPIC_API_KEY:-}
    volumes:
      - pi-cloud-data:/data
      - /var/run/docker.sock:/var/run/docker.sock

  pi-cloud-worker-build:
    build:
      context: ./worker
    image: pi-cloud-worker:latest
    profiles: ["build-worker"]

volumes:
  pi-cloud-data:
```

Document that mounting `/var/run/docker.sock` is root-equivalent access to the host.

## 17. Milestones

### Milestone 1: Project scaffold

Deliverables:

- `package.json`.
- TypeScript config.
- Express server.
- Config parser.
- Auth middleware.
- Health endpoint.
- Dockerfile for control plane.

Acceptance criteria:

- `npm run dev` starts API.
- `GET /healthz` works.
- Protected route rejects missing/invalid bearer token.

### Milestone 2: SQLite persistence

Deliverables:

- SQLite initialization and migrations.
- Agent/run/env/event repositories.
- AES-256-GCM encryption helper.

Acceptance criteria:

- Can create/list/get/delete agent records.
- Env vars persist encrypted.
- Secret values are not returned by API.

### Milestone 3: API without execution

Deliverables:

- All MVP routes implemented with DB state.
- Run status transitions stubbed.
- SSE endpoint replays stored test events.

Acceptance criteria:

- API shape matches PRD.
- `agent` responses contain no status.
- `run` responses contain status.
- `DELETE /agents/:id` hard deletes local rows.

### Milestone 4: Worker image

Deliverables:

- `worker/Dockerfile`.
- Bundled Pi Cloud Git extension placeholder.
- Worker image build docs.

Acceptance criteria:

- Worker image has `pi`, `git`, `bash`, and `rg` available.
- Container can be started with `sleep infinity`.
- `docker exec <container> pi --mode rpc --no-session` starts.

### Milestone 5: dockerode worker lifecycle

Deliverables:

- Docker service wrapper.
- Worker manager create/reuse/remove.
- Container labels/mounts/env injection.
- TTL sweeper basics.

Acceptance criteria:

- Creating an agent starts a labeled worker.
- Follow-up run reuses live worker.
- TTL cleanup removes idle worker.
- TTL `0` removes worker immediately after run terminal state.

### Milestone 6: Pi RPC client

Deliverables:

- Strict JSONL parser.
- RPC command/response correlation.
- Pi event emitter.
- Abort support.

Acceptance criteria:

- Can start Pi RPC in worker.
- Can send `get_state`.
- Can send `prompt`.
- Can receive text deltas and `agent_end`.
- Can send `abort`.

### Milestone 7: Run orchestration happy path

Deliverables:

- Clone repo.
- Checkout starting ref or saved branch.
- Write `current_run.json` before every run.
- Start Pi RPC.
- Persist session file.
- Stream/persist Pi events.

Acceptance criteria:

- `POST /agents` starts real Pi work in a worker.
- `GET /stream` shows assistant/tool events.
- Pi session file is stored under agent data dir.
- Follow-up run after live worker reuse works.

### Milestone 8: Git lifecycle extension

Deliverables:

- Full `agent_end` extension.
- Branch/commit LLM generation with fallback.
- Git commit and push.
- Result JSON write.
- Control plane result parsing.

Acceptance criteria:

- First dirty run creates semantic branch and pushes.
- Run stores `git.branch` and `git.commitSha`.
- Agent stores saved branch.
- Follow-up run uses saved branch and pushes another commit.
- No-change run finishes without push.
- Git failure marks run `ERROR`.

### Milestone 9: Resume after TTL

Deliverables:

- Worker recreation after cleanup.
- Clone repo again.
- Checkout saved branch.
- Start Pi RPC.
- Switch to persisted session file.

Acceptance criteria:

- Let TTL remove worker.
- Create follow-up run.
- New worker starts.
- Saved branch is checked out.
- Pi session context is restored.
- New commit is pushed to same branch.

### Milestone 10: Hard delete and reconciliation

Deliverables:

- Robust hard delete.
- Startup reconciliation.
- Stale run erroring.
- Orphan container cleanup.

Acceptance criteria:

- Deleting agent removes local DB rows and data dir.
- Deleting active agent stops/removes worker.
- Restart marks active runs `ERROR`.
- Orphan labeled containers are removed or reconciled.

### Milestone 11: End-to-end demo docs

Deliverables:

- README quickstart.
- Example curl commands.
- Security notes.
- Troubleshooting section.

Acceptance criteria:

- User can run Pi Cloud locally with Docker Compose.
- User can start an agent against a GitHub test repo.
- User can watch SSE.
- User can see pushed branch on GitHub.

## 18. Testing strategy

### 18.1 Unit tests

Cover:

- ID validation/generation.
- Env var encryption/decryption.
- API request validation.
- Branch name sanitizer.
- Commit message fallback.
- JSONL parser edge cases.
- SSE replay logic.

### 18.2 Integration tests

Cover:

- SQLite repositories.
- API routes with auth.
- Docker service against local Docker daemon, optionally gated by env.
- Pi RPC client against worker image.

### 18.3 End-to-end test

Use a disposable GitHub repo or local bare Git remote.

Happy path:

1. Start control plane.
2. Create agent.
3. Wait for terminal run.
4. Assert branch pushed.
5. Start follow-up run.
6. Assert second commit on same branch.
7. TTL cleanup.
8. Follow-up after TTL.
9. Assert session resumes and branch remains same.

## 19. Implementation risks

| Risk                                                          | Mitigation                                                                                    |
| ------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Docker socket is powerful                                     | Document clearly; single-tenant trusted host only.                                            |
| Pi RPC stream parsing bugs                                    | Implement strict LF JSONL parser per Pi docs.                                                 |
| Control plane restart loses active RPC stream                 | v0 marks active runs `ERROR`; recovery later.                                                 |
| Git auth leakage                                              | Use askpass; mask tokens in logs; never return remote URLs with tokens.                       |
| Extension result missing                                      | Timeout and mark run `ERROR`.                                                                 |
| Worker image customization breaks assumptions                 | Document custom image contract and validate tools during setup.                               |
| Native SQLite package install issues                          | Choose SQLite package compatible with control-plane base image; install build deps if needed. |
| Failed runs with uncommitted changes and TTL 0 lose workspace | Document behavior; future patch/diff preservation can address this.                           |

## 20. Future work

Potential post-v0 additions:

- PR creation.
- Archive/unarchive.
- Patch/diff capture for failed runs before TTL cleanup.
- Workspace volume persistence option.
- Env var update endpoint.
- Artifact collection.
- Multi-repo support.
- MCP support.
- More robust active-run recovery after control plane restart.
- Webhook notifications.
- Model listing endpoint.
- GitHub App auth instead of raw token auth.
