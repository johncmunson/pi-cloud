# Pi Cloud PRD

## 1. Summary

Pi Cloud is a simple, open-source, self-hostable, single-tenant control plane for running Pi coding-agent sessions in isolated Docker worker containers.

The API is loosely inspired by the Cursor Cloud Agents API, but it does not attempt wire-level compatibility. Pi Cloud should adopt familiar nouns such as **Agent**, **Run**, and **stream** where useful, while preferring Pi terminology and behavior when Pi's model differs.

At a high level:

1. A client creates a durable **Agent** with a repo and prompt.
2. Pi Cloud starts a Docker worker container for that agent.
3. The worker runs `pi --mode rpc` in a cloned repo workspace.
4. The agent completes work through Pi's normal agent loop.
5. A bundled Pi Cloud core extension handles branch naming, committing, and pushing to GitHub after `agent_end`.
6. The control plane persists session state, run/event metadata, and cleans up idle containers according to a configurable TTL.

## 2. Goals

- Provide a simple TypeScript/Express API for launching and managing Pi agent sessions.
- Run each active agent session in its own isolated Docker container.
- Use Pi's RPC mode for headless agent control.
- Persist Pi session state outside the worker container so agents can resume after their original container is gone.
- Dockerize the Express control plane.
- Use `dockerode` from the control plane to spawn and manage worker containers.
- Provide a minimal default worker image with Pi installed and ready to run.
- Allow users to provide custom worker images derived from the default image.
- Support GitHub repo clone, agent work, semantic branch creation, commit, and push.
- Expose a simple SSE stream for run progress.
- Keep the MVP focused and understandable.

## 3. Non-goals for MVP

The following are intentionally out of scope for the proof of concept:

- Cursor Cloud Agents API compatibility.
- Multi-tenant auth, organizations, users, or billing.
- Multi-repo environments.
- No-repo agents.
- Prompt images.
- MCP tools.
- Computer use.
- Remote desktop control.
- Demos/artifacts API.
- Automatic PR creation.
- Auto-fixing CI failures.
- Docker-in-Docker inside workers.
- Interactive extension UI bridging.
- Durable workspace persistence after container TTL expiration.

## 4. Core terminology

| Term                    | Meaning                                                                                         |
| ----------------------- | ----------------------------------------------------------------------------------------------- |
| Agent                   | Durable top-level Pi Cloud object representing one Pi session and repo workspace lineage.       |
| Run                     | One prompt execution against an Agent. Only one run may be active per Agent.                    |
| Worker container        | A Docker container dedicated to one active Agent.                                               |
| Workspace               | The cloned repository filesystem inside a worker container, usually under `/workspace/repo`.    |
| Pi session state        | Pi's persisted JSONL session/conversation state, stored outside the worker container.           |
| Control plane           | The Express API service that owns API state, Docker orchestration, SQLite persistence, and SSE. |
| Pi Cloud core extension | Bundled Pi extension loaded into workers to handle Git finalization after `agent_end`.          |

## 5. Object model

### 5.1 Agent

An Agent is durable and survives worker container cleanup. In MVP, Agents do not have a lifecycle status field: an existing Agent is considered active, and deletion is a hard delete. Archive/unarchive and soft-delete states are deferred.

Recommended ID format:

```txt
agent_<uuid>
```

Agent metadata includes:

- `id`
- `name`
- `repo.url`
- `repo.startingRef`
- `repo.currentBranch` once created/pushed
- `repo.lastPushedCommit` once available
- `workerImage`
- `containerId`, if a live/reusable container exists
- `session.id`
- `session.file`
- `session.dir`
- `containerIdleTtlSeconds`
- timestamps
- `latestRunId`

### 5.2 Run

A Run is one prompt execution for an Agent.

Recommended ID format:

```txt
run_<uuid>
```

Run metadata includes:

- `id`
- `agentId`
- `status`: `CREATING`, `RUNNING`, `FINISHED`, `ERROR`, `CANCELLED`
- `prompt.text`
- `result.text`
- `durationMs`
- `git.branch`
- `git.commit`
- `git.pushed`
- `git.reason`, e.g. `no_changes`
- `error`
- timestamps

Only one run may be active for an Agent at a time. Attempting to create a run while the latest run is `CREATING` or `RUNNING` returns `409 agent_busy`.

## 6. Public API requirements

All endpoints are protected by a single static bearer token.

```http
Authorization: Bearer <PI_CLOUD_API_TOKEN>
```

### 6.1 MVP endpoints

```txt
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

### 6.2 Create Agent

Creates an Agent and immediately enqueues its initial Run.

Minimum request shape:

```json
{
  "name": "Add setup docs",
  "prompt": {
    "text": "Add setup instructions to the README"
  },
  "repo": {
    "url": "https://github.com/acme/example.git",
    "startingRef": "main"
  },
  "model": "anthropic/claude-sonnet-4-20250514",
  "workerImage": "optional-custom-image:tag",
  "envVars": {
    "ANTHROPIC_API_KEY": "...",
    "GITHUB_TOKEN": "..."
  },
  "containerIdleTtlSeconds": 900
}
```

MVP constraints:

- `prompt.text` is required.
- Exactly one GitHub repo is required.
- `startingRef` defaults to the repo default branch if omitted, if detection is implemented; otherwise require it for MVP simplicity.
- `workerImage` defaults to the built-in Pi Cloud worker image.
- Prompt images are not supported in MVP.
- PR creation is not supported in MVP.

### 6.3 Create Run

Sends a follow-up prompt to an existing active Agent.

- The new run reuses the live container if available.
- If the previous container was cleaned up or is inactive, Pi Cloud creates a fresh container, clones the repo, checks out the Agent's current pushed branch, starts Pi RPC, and switches to the persisted Pi session file.
- The run is rejected with `409 agent_busy` if another run is active.

### 6.4 Stream Run

`GET /v1/agents/:agentId/runs/:runId/stream` returns Server-Sent Events.

SSE event types:

| Event       | Meaning                                   |
| ----------- | ----------------------------------------- |
| `status`    | Run status updates.                       |
| `assistant` | Assistant text deltas.                    |
| `thinking`  | Thinking deltas when exposed by Pi/model. |
| `tool_call` | Tool call start/update/end summaries.     |
| `result`    | Terminal result payload.                  |
| `error`     | Stream or run error.                      |
| `done`      | Stream complete.                          |

Pi Cloud should persist raw Pi RPC events and simplified stream events in SQLite. SSE replay with `Last-Event-ID` should be supported using monotonically increasing event sequence IDs.

### 6.5 Cancel Run

Cancellation behavior:

1. Send Pi RPC `abort` to the running Pi process.
2. Wait for a configurable grace period.
3. If the agent does not stop, stop the worker container.
4. Mark the run `CANCELLED`.

Cancelling a terminal run returns a conflict-style error.

### 6.6 Delete Agent

For MVP, deleting an Agent is a hard delete that permanently removes:

- Agent metadata.
- Run metadata and events.
- Persisted Pi session state.
- Any associated worker container.
- Any associated Docker volume or host data directory owned by Pi Cloud.

Archive/unarchive are deferred.

## 7. Container and worker requirements

### 7.1 Control plane Docker access

The Dockerized Express API uses `dockerode` and should normally access Docker through the host Docker socket:

```txt
/var/run/docker.sock:/var/run/docker.sock
```

This is root-equivalent access to the host and must be documented clearly as suitable only for trusted self-hosted deployments.

### 7.2 Worker container isolation

- Each actively running Agent gets its own Docker container.
- Parallel Agents run in parallel containers.
- Runs on the same Agent reuse the same container when it is still alive.
- A container is never shared across Agents.

### 7.3 Container TTL

Each Agent has a configurable idle TTL.

- TTL starts only after the Pi agent loop and Git finalization extension have completed.
- TTL of `0` means cleanup immediately after the run reaches a terminal state.
- TTL greater than `0` keeps the container/workspace available for fast follow-up runs.
- Regardless of TTL, Pi session state is always persisted outside the worker container.

### 7.4 Workspace persistence model

The cloned repo workspace is ephemeral and tied to the worker container.

When a container is removed after TTL:

- The workspace is removed with it.
- Pi session state remains.
- SQLite Agent/Run metadata remains.
- GitHub pushed branch/commit remains the source of truth for code state.

On resume after TTL:

1. Create a fresh worker container.
2. Clone the repo into `/workspace/repo`.
3. Checkout the Agent's current pushed branch if one exists; otherwise checkout `startingRef`.
4. Start `pi --mode rpc` in the repo directory.
5. Switch Pi to the persisted session file.
6. Send the new run prompt.

If a failed or cancelled run has uncommitted changes and TTL is `0`, those changes may be lost. This is acceptable for MVP and must be documented. Later versions may capture patches or persist workspaces.

### 7.5 Default worker image

The default worker image should follow Pi's plain Docker guidance as a starting point:

```dockerfile
FROM node:24-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends bash ca-certificates git ripgrep \
  && rm -rf /var/lib/apt/lists/*
RUN npm install -g --ignore-scripts @earendil-works/pi-coding-agent@<pinned-version>

WORKDIR /workspace
ENTRYPOINT ["pi"]
```

For Pi Cloud, the final worker image should also include:

- The Pi Cloud core extension.
- Any small setup scripts needed by the control plane.
- A command override-compatible runtime, typically started as `sleep infinity` so the control plane can clone/setup before launching Pi RPC with `docker exec`.

### 7.6 Custom worker image contract

A custom image must:

- Be derived from the default Pi Cloud worker image, or be behaviorally compatible with it.
- Provide `sh`, `bash`, `git`, and `pi` on `PATH`.
- Include the Pi Cloud core extension or an equivalent compatible extension.
- Provide writable `/workspace`.
- Allow the control plane to override the container command.
- Be capable of running `pi --mode rpc` in a repo directory.

## 8. Pi RPC requirements

Pi workers use RPC mode:

```bash
pi --mode rpc [options]
```

Important protocol details:

- JSONL over stdin/stdout.
- Split records only on `\n`, stripping optional trailing `\r`.
- Do not use Node `readline` for protocol parsing because it treats some Unicode separators as line breaks.
- Commands include `prompt`, `abort`, `get_state`, `switch_session`, `set_model`, `get_session_stats`, etc.
- Events include `agent_start`, `message_update`, `tool_execution_start`, `tool_execution_update`, `tool_execution_end`, `agent_end`, and more.

The control plane should implement a typed Pi RPC client that can:

- Start a Pi process inside a worker container.
- Send correlated commands with IDs.
- Parse responses and events.
- Map events to persisted run events and SSE events.
- Abort active runs.
- Switch to persisted sessions.
- Retrieve state/session metadata.

## 9. Git lifecycle requirements

Git finalization is handled by the bundled Pi Cloud core extension, not by the Express control plane.

### 9.1 Control plane responsibilities

Before each run for an Agent:

1. Create or reuse the worker container.
2. Clone the configured repo if the workspace is new or has expired.
3. Checkout `startingRef` for the first run, or the Agent branch for a follow-up run.
4. Start Pi RPC in the repo directory if it is not already running.
5. Load or switch to the persisted Pi session state.
6. Refresh current run context in a known file such as:

```txt
/pi-cloud/control/current-run.json
```

The current run context should be rewritten before every run, including follow-up runs, because it contains run-specific fields. It should include:

- `agentId`
- `runId`
- `repoUrl`
- `startingRef`
- `currentBranch`, if any
- paths for result output

### 9.2 Extension responsibilities

The Pi Cloud core extension listens for `agent_end`:

```ts
pi.on("agent_end", async (_event, ctx) => {
  // finalize git state
});
```

On `agent_end`, it should:

1. Check whether the current directory is a Git repo.
2. Check for uncommitted changes.
3. If there are no changes, write a structured result with `pushed: false` and `reason: "no_changes"`.
4. Gather context from:
   - last assistant message,
   - `git status --porcelain`,
   - `git diff --stat`,
   - possibly a truncated `git diff`.
5. Use an out-of-band LLM call through Pi's current model to generate:
   - semantic branch name,
   - thoughtful commit subject/body.
6. Sanitize branch name.
7. Create a branch if the Agent does not already have one.
8. For follow-up runs, continue committing to the same Agent branch.
9. Stage all changes.
10. Commit.
11. Push to GitHub.
12. Write structured result JSON for the control plane.

### 9.3 Branch model

Use one branch per Agent, not one branch per Run.

Branch naming format:

```txt
pi-cloud/<semantic-name>-<short-agent-or-run-id>
```

Examples:

```txt
pi-cloud/add-readme-setup-a1b2c3
pi-cloud/refactor-auth-middleware-f9e8d7
```

If a generated branch conflicts with an existing remote branch, append or replace the suffix with a unique short ID.

### 9.4 Commit behavior

- Commit messages are generated from the last assistant message and git diff context.
- The extension should create meaningful commit subjects and optional bodies.
- The extension should commit changed files even if tests fail, unless a future policy says otherwise.
- If commit or push fails, the run should be marked `ERROR` for MVP.

### 9.5 Result handoff to control plane

The extension writes a structured result file, for example:

```txt
/pi-cloud/results/<runId>.json
```

Example:

```json
{
  "agentId": "agent_...",
  "runId": "run_...",
  "status": "pushed",
  "branch": "pi-cloud/add-readme-setup-a1b2c3",
  "commit": "abc1234...",
  "pushed": true,
  "remote": "origin",
  "message": "Add README setup instructions"
}
```

No-change example:

```json
{
  "agentId": "agent_...",
  "runId": "run_...",
  "status": "no_changes",
  "pushed": false,
  "reason": "no_changes"
}
```

## 10. Persistence requirements

Use SQLite for MVP.

Persist:

- Agents.
- Runs.
- Run events, including SSE replay sequence IDs.
- Container IDs and status metadata.
- Repo branch/commit metadata.
- Session file paths.
- Config snapshots needed to recreate workers.

Persist Pi session files outside worker containers, either in:

- a host data directory mounted into workers, or
- a named Docker volume managed by Pi Cloud.

Containers and volumes should be labeled with Pi Cloud metadata for reconciliation and cleanup.

Suggested labels:

```txt
pi-cloud=true
pi-cloud.agent-id=<agentId>
pi-cloud.run-id=<runId>
```

## 11. Error and restart behavior

### 11.1 Run errors

A run should become `ERROR` when:

- worker creation fails,
- repo clone/checkout fails,
- Pi RPC fails to start,
- Pi agent loop fails unexpectedly,
- Git finalization fails,
- push fails.

The run should record a useful error message and any relevant diagnostic output.

### 11.2 Control plane restart

On startup, the control plane should reconcile Docker state by labels.

For MVP:

- Existing live containers can be discovered and associated with Agents when possible.
- Runs that were `CREATING` or `RUNNING` before restart may be marked `ERROR` or `UNKNOWN` unless robust recovery is implemented.
- The system should not leak orphan containers indefinitely.

## 12. Security requirements

- Single static bearer token required for all API endpoints.
- Never log secret values.
- Treat per-agent `envVars` as sensitive.
- For MVP, request-provided env vars may be stored minimally or avoided; document any plaintext persistence risk.
- GitHub token may be provided through server config or per-agent env vars.
- Use HTTPS token auth for GitHub clone/push in MVP.
- Document Docker socket security implications.
- Default to no Docker access inside workers.
- Default to non-privileged worker containers.
- Expose resource limits for worker containers.

## 13. Configuration requirements

Recommended environment variables:

| Variable                              | Purpose                                             |
| ------------------------------------- | --------------------------------------------------- |
| `PI_CLOUD_API_TOKEN`                  | Bearer token for API auth.                          |
| `PI_CLOUD_DATA_DIR`                   | Host data directory for SQLite and session state.   |
| `PI_CLOUD_WORKER_IMAGE`               | Default worker image.                               |
| `PI_CLOUD_CONTAINER_IDLE_TTL_SECONDS` | Default idle TTL.                                   |
| `PI_CLOUD_DOCKER_SOCKET`              | Docker socket path, default `/var/run/docker.sock`. |
| `PI_CLOUD_GITHUB_TOKEN`               | Optional default GitHub token.                      |
| `PI_CLOUD_DEFAULT_MODEL`              | Optional default Pi model.                          |
| `PI_CLOUD_WORKER_MEMORY`              | Default worker memory limit.                        |
| `PI_CLOUD_WORKER_CPUS`                | Default worker CPU limit.                           |
| `PI_CLOUD_RUN_TIMEOUT_SECONDS`        | Default run timeout.                                |
| `PI_CLOUD_ABORT_GRACE_SECONDS`        | Cancellation grace period.                          |

## 14. Acceptance criteria for MVP

A successful MVP demo should show:

1. Build and run the Dockerized Express control plane.
2. Build the default Pi Cloud worker image.
3. Create an Agent through `POST /v1/agents` with repo + prompt.
4. Worker container starts.
5. Repo is cloned.
6. Pi RPC starts.
7. Prompt is sent.
8. SSE stream emits status, assistant text, tool activity, and terminal result.
9. Pi Cloud extension creates a semantic branch, commits changes, and pushes to GitHub.
10. `GET /v1/agents/:agentId/runs/:runId` returns `FINISHED` with branch and commit metadata.
11. A follow-up run on the same Agent reuses the live container when TTL has not expired.
12. After TTL expiration, the container is removed.
13. A later follow-up run recreates a container, checks out the pushed branch, switches to persisted Pi session state, and continues.
14. `DELETE /v1/agents/:agentId` removes API state, session state, and containers.
