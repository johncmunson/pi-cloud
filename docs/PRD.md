# Pi Cloud PRD

Status: Draft v0  
Last updated: 2026-06-21

## 1. Summary

Pi Cloud is a simple, self-hostable control plane for running [Pi coding agent](https://pi.dev)-based cloud coding sessions in isolated Docker containers.

It is loosely inspired by the Cursor Cloud Agents API, but it is not intended to be API-compatible or achieve feature parity. Pi Cloud should use established Cursor-style nouns such as `agents`, `runs`, and `stream` where they make sense, while preferring Pi-native concepts where Pi has different semantics.

At v0, Pi Cloud provides:

- A TypeScript/Express HTTP API.
- Dockerized deployment for the control plane.
- `dockerode`-based worker container lifecycle management.
- One isolated Docker worker container per active Pi agent.
- Pi running in RPC mode inside each worker container.
- Durable Pi session state independent of worker container lifetime.
- Configurable container idle TTL cleanup.
- A bundled Pi Cloud core extension that handles Git branch/commit/push after each agent run.

## 2. Goals

1. Provide a minimal Cloud Agents-like API for Pi.
2. Support parallel agent sessions via isolated Docker containers.
3. Persist agent session state so agents can be resumed after worker cleanup.
4. Allow worker containers to be short-lived and disposable.
5. Use a default minimal Pi-ready worker image.
6. Allow custom worker images derived from the default worker image.
7. Support single-repository GitHub workflows:
   - clone repo
   - work on starting ref or saved branch
   - create semantic branch on first dirty run
   - commit changes
   - push branch
8. Keep the system open source, self-hostable, and single-tenant.
9. Keep the v0 architecture understandable and easy to run locally.

## 3. Non-goals

The following are explicitly out of scope for v0:

- Cursor API compatibility.
- Multi-tenant auth, users, teams, or billing.
- MCP tools.
- Remote desktop / browser / computer use.
- Demos, artifacts, screenshots, videos, or hosted previews.
- Multi-repo environments.
- Automatic PR creation.
- Automatic CI repair loops.
- Docker-in-Docker inside worker containers.
- Interactive Pi extension UI bridging.
- Archive/unarchive semantics.
- Agent status fields.
- Persisting full workspaces after container TTL.

## 4. Product principles

| Principle                         | Implication                                                                                          |
| --------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Pi-native                         | Use Pi RPC, Pi sessions, and Pi extensions rather than recreating all behavior in the control plane. |
| Simple control plane              | Express manages orchestration, state, Docker, and API. Pi does agent work.                           |
| Disposable runtime                | Worker containers and workspaces are runtime cache, not durable source of truth.                     |
| Durable session state             | Pi session files and agent metadata survive worker cleanup.                                          |
| Git as code state source of truth | After a successful dirty run, pushed Git branches preserve code changes.                             |
| Single tenant                     | A single static API token and self-hosted deployment are sufficient for v0.                          |

## 5. Key concepts

### 5.1 Agent

An `agent` is a durable Pi Cloud record that owns:

- Pi session state.
- Repository configuration.
- The current pushed Git branch, if one exists.
- Encrypted agent-scoped environment variables.
- Worker image and resource configuration.
- Idle TTL configuration.

An agent has **no status field**. It either exists in the database or it does not.

Deleting an agent is a hard delete.

### 5.2 Run

A `run` is one prompt execution for an agent.

Runs have status because execution is temporal and observable.

Allowed run statuses:

| Status      | Meaning                                                                         |
| ----------- | ------------------------------------------------------------------------------- |
| `CREATING`  | Run has been accepted and worker setup is in progress.                          |
| `RUNNING`   | Prompt has been sent to Pi or Pi/Git post-processing is still active.           |
| `FINISHED`  | Pi completed and Git finalization succeeded or there were no changes to commit. |
| `ERROR`     | Worker setup, Pi execution, or Git finalization failed.                         |
| `CANCELLED` | Run was cancelled by API request.                                               |

Only one run may be active for an agent at a time. Creating a run while another run is `CREATING` or `RUNNING` returns `409 agent_busy`.

### 5.3 Worker container

A worker container is an ephemeral Docker container that runs Pi for one agent.

- Active agents have at most one worker container.
- Parallel agents run in separate worker containers.
- A worker container may be reused across runs while it remains alive.
- A worker container is cleaned up after the configured idle TTL.
- TTL `0` means cleanup as soon as the run reaches a terminal state and Git finalization is complete.

Worker containers are runtime infrastructure and are not part of the durable agent API model.

### 5.4 Workspace

The workspace is the cloned repository inside the worker container, for example `/workspace/repo`.

For v0, workspaces are ephemeral and tied to the worker container. If the worker is deleted after TTL, the workspace is deleted too.

Durable code state comes from pushed Git branches. Durable conversation/session state comes from persisted Pi session files.

### 5.5 Pi session state

Pi session state must be persisted outside the worker container and mounted into workers at a stable path.

This allows an agent to resume even if its previous worker container was deleted.

### 5.6 Agent environment variables

Agent-scoped `envVars` may be supplied when an agent is created. Because workers are disposable and agents can resume after TTL cleanup, these environment variables must be persisted.

Requirements:

- Store encrypted at rest.
- Decrypt only when starting a worker for the agent.
- Never return secret values from the API.
- Return names only when metadata is needed.
- For v0, env vars are create-time only and cannot be updated later.

## 6. Runtime architecture

```text
Client
  |
  | HTTP/SSE + Bearer token
  v
Express control plane
  |-- SQLite metadata/events/env vars
  |-- persistent data dir for Pi sessions/control/results
  |-- dockerode via Docker socket
  v
Docker worker container per active agent
  |-- cloned repo in /workspace/repo
  |-- mounted Pi session dir
  |-- mounted Pi Cloud control/results dir
  |-- pi --mode rpc
  |-- Pi Cloud Git lifecycle extension
```

## 7. Storage model

Pi Cloud uses SQLite plus a persistent data directory.

### 7.1 SQLite stores

SQLite stores:

- Agents.
- Runs.
- Run events for SSE replay.
- Encrypted agent env vars.
- Current saved branch per agent.
- Current Pi session file metadata.
- Worker/container metadata needed for reconciliation.

### 7.2 Data directory

A host data directory is mounted by the control plane and selectively mounted into workers.

Recommended layout:

```text
/data
  /db
    pi-cloud.sqlite
  /agents
    /agent_<uuid>
      /sessions
      /control
        current_run.json
      /results
        run_<uuid>.json
```

Inside workers, the same agent-specific data is mounted at stable paths:

```text
/pi-cloud/sessions
/pi-cloud/control/current_run.json
/pi-cloud/results
```

## 8. Git lifecycle

Git lifecycle is handled by a bundled Pi Cloud core extension, not by the Express control plane.

### 8.1 Control plane responsibilities

Before a run starts, the control plane ensures:

1. Worker container exists or is created.
2. Repository is cloned into the workspace if needed.
3. Correct branch/ref is checked out:
   - If `agent.branch` exists, checkout that branch.
   - Otherwise checkout `repo.startingRef` or provider default branch.
4. `current_run.json` is written before every run.
5. Pi RPC is started or reused.
6. Prompt is sent to Pi.

The control plane does not generate branch names, commit messages, or perform normal post-run commits.

### 8.2 Extension responsibilities

The Pi Cloud Git lifecycle extension runs on:

```ts
pi.on("agent_end", async (_event, ctx) => { ... })
```

After the main agent loop completes, the extension:

1. Reads `/pi-cloud/control/current_run.json`.
2. Checks whether the repo has changes.
3. If no changes exist, writes a `no_changes` result.
4. If changes exist and no saved branch exists:
   - Uses an out-of-band LLM call based on the last assistant message and Git diff context to generate a semantic branch name.
   - Sanitizes the branch name.
   - Appends a short stable suffix to avoid collisions.
   - Creates/checks out `pi-cloud/<semantic-name>-<suffix>`.
5. If a saved branch exists:
   - Uses the already checked-out saved branch.
6. Generates a thoughtful commit message using an out-of-band LLM call.
7. Falls back to deterministic branch/commit text if naming generation fails.
8. Stages all changes.
9. Commits.
10. Pushes to GitHub.
11. Writes structured result JSON to `/pi-cloud/results/<runId>.json`.

### 8.3 First run vs later runs

- `agent.branch` starts as `null`.
- The first dirty successful run creates a new branch, commits, pushes, and persists the branch.
- Later runs use the saved branch, commit, and push.
- If early runs produce no changes or fail before push, the agent remains branchless. The next dirty successful run behaves like the first dirty run.

### 8.4 Git failure behavior

| Failure                        | Behavior                                         |
| ------------------------------ | ------------------------------------------------ |
| Branch/commit LLM naming fails | Use deterministic fallback. Do not fail the run. |
| `git commit` fails             | Mark run `ERROR`.                                |
| `git push` fails               | Mark run `ERROR`.                                |
| No changes                     | Mark run `FINISHED` with `git.pushed = false`.   |

### 8.5 GitHub auth

v0 targets GitHub HTTPS auth.

Recommended behavior:

- Accept a global `GITHUB_TOKEN` through control plane configuration.
- Allow per-agent `envVars.GITHUB_TOKEN` to override or supplement global auth.
- Use `GIT_ASKPASS` and `GIT_TERMINAL_PROMPT=0` inside workers.
- Avoid embedding tokens in remote URLs or logs.

## 9. Control file schemas

### 9.1 `current_run.json`

The control plane rewrites `current_run.json` before **every** run.

Example:

```json
{
  "schemaVersion": 1,
  "agentId": "agent_00000000-0000-0000-0000-000000000001",
  "runId": "run_00000000-0000-0000-0000-000000000001",
  "repo": {
    "url": "https://github.com/acme/example",
    "startingRef": "main",
    "savedBranch": null
  },
  "branch": {
    "createIfDirty": true,
    "prefix": "pi-cloud"
  },
  "resultFile": "/pi-cloud/results/run_00000000-0000-0000-0000-000000000001.json",
  "createdAt": "2026-06-21T00:00:00.000Z"
}
```

For later runs, `repo.savedBranch` is the saved branch name.

### 9.2 Result file

Example pushed result:

```json
{
  "schemaVersion": 1,
  "agentId": "agent_00000000-0000-0000-0000-000000000001",
  "runId": "run_00000000-0000-0000-0000-000000000001",
  "status": "pushed",
  "branch": "pi-cloud/add-auth-tests-a1b2c3",
  "commitSha": "abc1234",
  "commitMessage": "Add authentication tests",
  "pushedAt": "2026-06-21T00:05:00.000Z"
}
```

Example no-changes result:

```json
{
  "schemaVersion": 1,
  "agentId": "agent_00000000-0000-0000-0000-000000000001",
  "runId": "run_00000000-0000-0000-0000-000000000001",
  "status": "no_changes",
  "pushedAt": null
}
```

Example error result:

```json
{
  "schemaVersion": 1,
  "agentId": "agent_00000000-0000-0000-0000-000000000001",
  "runId": "run_00000000-0000-0000-0000-000000000001",
  "status": "error",
  "error": {
    "code": "git_push_failed",
    "message": "Authentication failed"
  }
}
```

## 10. API

All API routes require bearer token auth:

```http
Authorization: Bearer <PI_CLOUD_API_TOKEN>
```

### 10.1 Create agent

```http
POST /v1/agents
```

Creates an agent and immediately starts its initial run.

Request:

```json
{
  "name": "Add README setup instructions",
  "prompt": {
    "text": "Add a README with setup instructions."
  },
  "repo": {
    "url": "https://github.com/acme/example",
    "startingRef": "main"
  },
  "model": {
    "id": "anthropic/claude-sonnet-4-20250514:medium"
  },
  "workerImage": "pi-cloud-worker:latest",
  "envVars": {
    "ANTHROPIC_API_KEY": "...",
    "GITHUB_TOKEN": "..."
  },
  "containerIdleTtlSeconds": 900
}
```

Response:

```json
{
  "agent": {
    "id": "agent_00000000-0000-0000-0000-000000000001",
    "name": "Add README setup instructions",
    "repo": {
      "url": "https://github.com/acme/example",
      "startingRef": "main"
    },
    "branch": null,
    "workerImage": "pi-cloud-worker:latest",
    "containerIdleTtlSeconds": 900,
    "envVarNames": ["ANTHROPIC_API_KEY", "GITHUB_TOKEN"],
    "createdAt": "2026-06-21T00:00:00.000Z",
    "updatedAt": "2026-06-21T00:00:00.000Z",
    "latestRunId": "run_00000000-0000-0000-0000-000000000001"
  },
  "run": {
    "id": "run_00000000-0000-0000-0000-000000000001",
    "agentId": "agent_00000000-0000-0000-0000-000000000001",
    "status": "CREATING",
    "createdAt": "2026-06-21T00:00:00.000Z",
    "updatedAt": "2026-06-21T00:00:00.000Z"
  }
}
```

### 10.2 List agents

```http
GET /v1/agents?limit=20&cursor=<cursor>
```

Returns newest agents first. Agents have no status.

### 10.3 Get agent

```http
GET /v1/agents/:agentId
```

Returns agent metadata, current saved branch, env var names, and latest run id.

### 10.4 Delete agent

```http
DELETE /v1/agents/:agentId
```

Hard deletes the agent.

Deletion removes:

- Agent DB row.
- Runs.
- Events.
- Encrypted env vars.
- Persisted Pi session files.
- Control/result files.
- Live worker container, if present.

Deletion does **not** delete remote GitHub branches or commits.

### 10.5 Create follow-up run

```http
POST /v1/agents/:agentId/runs
```

Request:

```json
{
  "prompt": {
    "text": "Also add troubleshooting notes."
  }
}
```

Response:

```json
{
  "run": {
    "id": "run_00000000-0000-0000-0000-000000000002",
    "agentId": "agent_00000000-0000-0000-0000-000000000001",
    "status": "CREATING",
    "createdAt": "2026-06-21T00:10:00.000Z",
    "updatedAt": "2026-06-21T00:10:00.000Z"
  }
}
```

If another run is active for the agent, return `409 agent_busy`.

### 10.6 List runs

```http
GET /v1/agents/:agentId/runs?limit=20&cursor=<cursor>
```

Returns newest runs first.

### 10.7 Get run

```http
GET /v1/agents/:agentId/runs/:runId
```

Terminal response example:

```json
{
  "id": "run_00000000-0000-0000-0000-000000000001",
  "agentId": "agent_00000000-0000-0000-0000-000000000001",
  "status": "FINISHED",
  "createdAt": "2026-06-21T00:00:00.000Z",
  "updatedAt": "2026-06-21T00:05:00.000Z",
  "durationMs": 300000,
  "result": "Added README.md with setup instructions.",
  "git": {
    "pushed": true,
    "branch": "pi-cloud/add-readme-setup-a1b2c3",
    "commitSha": "abc1234"
  }
}
```

### 10.8 Stream run

```http
GET /v1/agents/:agentId/runs/:runId/stream
Accept: text/event-stream
```

SSE event types:

| Event       | Data                                          |
| ----------- | --------------------------------------------- |
| `status`    | `{ runId, status }`                           |
| `assistant` | `{ text }`                                    |
| `thinking`  | `{ text }`                                    |
| `tool_call` | `{ callId, name, status, args?, result? }`    |
| `result`    | `{ runId, status, text?, durationMs?, git? }` |
| `error`     | `{ code, message }`                           |
| `done`      | `{}`                                          |
| `heartbeat` | `{}`                                          |

SSE replay uses persisted event IDs from SQLite. If `Last-Event-ID` is provided, stream events after that ID. If omitted, stream from the beginning of the run and then follow live events.

### 10.9 Cancel run

```http
POST /v1/agents/:agentId/runs/:runId/cancel
```

Behavior:

1. Send Pi RPC `abort`.
2. Wait for a configurable grace period.
3. If Pi does not stop, stop the worker container.
4. Mark run `CANCELLED`.

## 11. Worker image

The default worker image should be based on Pi's Docker guidance.

Required contents:

- Node.js runtime.
- `bash`.
- `ca-certificates`.
- `git`.
- `ripgrep`.
- Globally installed, pinned `@earendil-works/pi-coding-agent`.
- Pi Cloud Git lifecycle extension.

Custom worker images must provide:

- `sh` and `bash`.
- `git`.
- `pi` on `PATH`.
- Writable `/workspace`.
- Ability to run an overridden command such as `sleep infinity`.
- Compatibility with mounted `/pi-cloud/*` paths.

## 12. Runtime configuration

The control plane should support global defaults and per-agent overrides for:

- Worker image.
- Container idle TTL.
- Run timeout.
- Memory limit.
- CPU limit.
- PID limit.
- Network mode.

## 13. Security requirements

1. All API routes require bearer token authentication.
2. The control plane is single tenant.
3. Agent env vars are encrypted at rest.
4. Secret values are never returned from API responses.
5. Docker socket mounting must be documented as root-equivalent host access.
6. Worker containers should be labeled for cleanup/reconciliation.
7. GitHub tokens must not be logged or embedded in returned URLs.
8. Pi extensions run with permissions inside the worker and should be treated as trusted code.

## 14. Restart and reconciliation behavior

On control plane startup:

1. Reconcile Docker containers by Pi Cloud labels.
2. Mark any `CREATING` or `RUNNING` runs left over from a prior process as `ERROR` with a restart diagnostic.
3. Preserve agents and Pi session state.
4. Leave remote Git branches untouched.
5. Clean up containers that no longer map to an existing agent.

Robust active-run recovery is out of scope for v0.

## 15. MVP success criteria

A user can:

1. Start Pi Cloud with Docker Compose.
2. Call `POST /v1/agents` with a GitHub repo, prompt, model/API key env vars, and GitHub token.
3. Watch progress via SSE.
4. See Pi edit code inside an isolated worker container.
5. See the Pi Cloud extension create a semantic branch, commit changes, and push to GitHub.
6. Call `POST /v1/agents/:id/runs` for a follow-up task.
7. Have the follow-up run use the saved branch.
8. Let the worker TTL expire.
9. Start another follow-up run after TTL and have Pi Cloud recreate the worker, restore session state, checkout the saved branch, and continue.
10. Hard delete the agent and remove all local Pi Cloud state for it.
