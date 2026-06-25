# Pi Cloud MVP One-Pager

## Vision

Pi Cloud is a simple, open-source, self-hostable control plane for running Pi coding-agent sessions in isolated Docker containers. It is inspired by Cursor Cloud Agents API, but it should prefer Pi terminology and Pi-native behavior where that produces a better self-hosted product.

The MVP goal is practical and narrow: launch a durable Pi Agent against a GitHub repository, stream its progress, persist its Pi session state, and let it commit and push a working branch when the run is complete.

## Product Principles

- **Single-tenant and self-hosted**: intended for one trusted user/team on trusted infrastructure.
- **API-only MVP**: no web UI required for the first version.
- **Durable Agent, disposable worker**: the Agent/session/branch lineage persists; containers are replaceable.
- **One Agent = one branch lineage**: follow-up Runs continue on the same branch lineage.
- **One Run = one prompt + one commit attempt**: a successful Run may produce one commit, or no commit if there are no changes.
- **GitHub branch + Pi session file are the recovery points**: worker workspaces are ephemeral.
- **Cursor-inspired, not Cursor-compatible**: reuse useful nouns like Agents/Runs/SSE, but do not contort Pi Cloud into exact Cursor API behavior.

## Core Concepts

### Agent

A durable top-level object representing:

- one Pi conversation/session,
- one GitHub repo,
- one starting ref,
- one generated or user-provided branch name,
- one immutable model configuration,
- one immutable runtime configuration,
- encrypted agent-scoped env vars,
- persisted Pi session files,
- current/last worker container metadata,
- latest Run metadata.

Agents do not need a rich durable status for MVP. An Agent is either present or deleted; activity is derived from its latest Run.

### Run

A Run is one prompt execution on an Agent. Only one Run may be active per Agent. Parallel work is achieved by creating multiple Agents.

Durable Run statuses:

```txt
CREATING
RUNNING
FINISHED
ERROR
CANCELLED
```

Detailed progress such as `cloning`, `setup`, `starting_pi`, `agent`, and `git_finalization` should be emitted as stream phases, not stored as durable statuses.

### Worker Container

A worker container is the disposable runtime for an active Agent. It contains:

- the working checkout,
- the live `pi --mode rpc` process,
- runtime env vars,
- the active workspace state.

A worker may be retained after a Run for an idle TTL. A retained worker is considered **hot**. Once removed, future Runs are **cold** and reconstruct state from durable data.

### Pi Session State

Pi session JSONL files are stored outside the worker container via `--session-dir`. They survive container cleanup and are deleted only when the Agent is hard-deleted.

### Workspace

The workspace is the cloned repo filesystem inside the worker, normally at `/workspace/repo`. It is TTL-managed and ephemeral. After cleanup, GitHub branches and persisted Pi session files are the durable sources of truth.

## Technical Shape

- **Language/API**: TypeScript + Express.
- **Runtime**: the control plane itself runs in Docker.
- **Docker control**: use `dockerode` against the host Docker daemon.
- **Database**: SQLite for Agents, Runs, Events, branch metadata, container metadata, timestamps, and final results.
- **Worker isolation**: each active Agent runs in its own Docker container.
- **Pi execution**: workers run `pi --mode rpc --approve`; the control plane communicates with Pi over JSONL RPC.
- **Project trust in RPC mode**: because RPC mode is non-interactive and cannot show Pi's project-trust prompt, Pi Cloud explicitly approves project trust for each Pi process launch so repo-local `.pi` settings/resources and `.agents/skills` load consistently. This is a trust decision for project resources, not a sandbox boundary.
- **Default worker image**: based on Pi Docker guidance: Node image plus `bash`, `ca-certificates`, `git`, `ripgrep`, and pinned Pi install.
- **Custom worker images**: supported as an advanced option, but must preserve `pi`, `git`, `bash`, and `/workspace`.
- **Container reconciliation**: use Docker labels for discovery, cleanup, and restart reconciliation.

## Model Rules

- Pi Cloud may have a global default model.
- Agent creation may specify a model.
- If no global default exists, Agent creation must specify a model.
- The resolved Agent model is frozen for the Agent lifetime.
- Follow-up Runs do not support model override in MVP.
- There is no separate utility model in MVP.
- Bundled lifecycle extensions use the same Agent model out-of-band from the main agent loop for branch naming and commit message generation.

## Git and Branch Rules

- GitHub HTTPS repos only for MVP.
- `startingRef` is optional; if omitted, resolve the repo default branch during preparation.
- Pi Cloud always works on a new branch for MVP; it does not push directly to the starting branch.
- Auto-generated branch names use a semantic slug plus a short unique suffix, preferably under a Pi prefix such as `pi/<slug>-<id>`.
- A user may provide an explicit branch name on Agent creation.
- Explicit branch names are used exactly as provided; do not silently add suffixes. If a conflict is discovered, fail the Run/creation with a clear conflict error.
- Follow-up Runs cannot override the branch.
- Successful Runs create at most one commit.
- If there are no changes, the Run finishes with `noChanges: true` and no commit SHA.
- If branch-name generation or commit-message generation fails, use a deterministic fallback and continue.
- If commit or push fails, mark the Run `ERROR`.
- Deleting an Agent never deletes the remote GitHub branch or commits.

## Bundled Pi Cloud Lifecycle Extensions

Pi Cloud should include a bundled core extension or extension set for lifecycle automation.

### Branch Preparation

Before the main agent work begins, a bundled `prepare_branch` flow should:

1. determine the branch name,
2. use the Agent model out-of-band to produce a semantic branch slug when auto-generating,
3. fall back to deterministic slug generation if needed,
4. create and switch to the working branch,
5. write structured branch metadata for the control plane.

### Git Finalization

After the main agent finishes, a bundled finalization flow should:

1. detect whether tracked/untracked, non-ignored changes exist,
2. if no changes exist, write structured `noChanges: true` metadata,
3. if changes exist, generate a thoughtful commit message using the Agent model out-of-band,
4. fall back to a deterministic commit message if generation fails,
5. stage and commit changes,
6. push the branch to GitHub,
7. write structured result metadata for the control plane.

The Run is not `FINISHED` until Pi execution and Git finalization are complete.

## Lifecycle: First Run

1. Client calls `POST /v1/agents` with repo URL, optional starting ref, prompt, optional model, optional name, optional env vars, optional setup command, optional worker image, optional explicit branch name, and optional resource limits.
2. Control plane performs cheap request validation only, creates Agent and initial Run records, and returns immediately with the Run in `CREATING`.
3. Worker manager starts a Docker container for the Agent.
4. Repo is cloned into `/workspace/repo`.
5. If a setup command is configured, run it once for this cold container.
6. Pi starts as `pi --mode rpc --approve` in the repo directory with the persisted session directory mounted.
7. The bundled branch preparation flow creates/switches to the working branch.
8. Control plane sends the prompt over Pi RPC.
9. Control plane streams simplified SSE events to clients and persists simplified and raw events.
10. Pi performs the coding task with normal Pi tools and session semantics.
11. Bundled Git finalization detects changes, commits if needed, pushes if needed, and writes result metadata.
12. Control plane records terminal Run result.
13. Worker container is retained for idle TTL or removed immediately if TTL is `0`.

## Lifecycle: Follow-Up Run on a Hot Container

1. Client calls `POST /v1/agents/:agentId/runs` with a follow-up prompt.
2. If another Run is active for the Agent, return `409 agent_busy`.
3. Reuse the hot container and current workspace.
4. Do not rerun setup.
5. Do not fetch/pull by default; the hot workspace is considered freshest.
6. Send the follow-up prompt into the persisted Pi session.
7. Finalize Git the same way as the first Run.

## Lifecycle: Follow-Up Run After TTL / Cold Resume

1. Start a new worker container.
2. Clone/fetch the repo.
3. If a remote working branch exists, check it out.
4. If no remote working branch exists because previous Runs had `noChanges: true`, recreate the local branch from the stored base commit and stored branch name.
5. Mount the persisted Pi session directory.
6. Reinject encrypted Agent env vars.
7. Run the setup command once for the cold container, if configured.
8. Start `pi --mode rpc --approve` and continue with the follow-up prompt.
9. Finalize Git the same way.

If a previous `ERROR` or `CANCELLED` Run left dirty unpushed changes, a hot follow-up may continue from that dirty workspace. A cold follow-up resumes from the last durable pushed/base state and may lose unpushed dirty workspace state.

## No-Changes Semantics

No-changes Runs are first-class successful Runs.

- First Run with no changes: do not push an empty branch. Store branch name and resolved base commit so a cold follow-up can recreate the branch locally.
- Later Run with no changes after prior pushed commits: keep using the existing remote branch.
- Final result should include `noChanges: true`, branch metadata, final assistant text, and no commit SHA.

## Streaming

Streaming uses Server-Sent Events.

MVP event names:

```txt
status
assistant
thinking
tool_call
result
error
done
heartbeat
```

Requirements:

- Streams are observational; Runs continue even if no client is connected.
- Streams are replayable from persisted simplified events.
- Persisted simplified events have monotonic per-Run numeric sequences; public SSE `id:` values encode them as `{runId}:{sequence}`, for example `run-def456:1`.
- `Last-Event-ID` resume accepts either a legacy numeric sequence such as `1` or a composite `{runId}:{sequence}` value, and resumes after that sequence for the requested Run.
- Malformed resume IDs, non-existent IDs, and composite IDs for a different Run should return `400 invalid_last_event_id`.
- `GET /v1/agents/:agentId/runs/:runId/stream` after terminal completion should replay the Run and then emit `done`.
- `status` events include durable status and optional phase, for example `{ status: "RUNNING", phase: "cloning" }`.
- `thinking` should be configurable and off by default.
- `heartbeat` events are live-only, have no persisted sequence/SSE ID, and are not stored or replayed.
- Raw Pi events may be persisted for debugging/replay, but the public stream should expose simplified events.
- Terminal failures should emit useful `error` events and still emit a terminal `result` followed by `done`.

## API Scope

MVP endpoints:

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

### Create Agent Request Shape

MVP request fields should include:

- `prompt.text` required,
- `repo.url` required,
- `repo.startingRef` optional,
- `name` optional,
- `model` optional if global default exists,
- `branchName` optional explicit branch name,
- `envVars` optional Agent-scoped env vars,
- `setupCommand` optional Agent-scoped cold-start setup command,
- `workerImage` optional image derived from the default worker image,
- resource limits optional.

Prompt images, plan mode, MCP servers, no-repo Agents, multi-repo Agents, and per-run model overrides are out of scope.

### Create Run Request Shape

Follow-up Run creation accepts:

- `prompt.text` required.

No branch override, model override, env var override, prompt images, or plan mode in MVP.

### Response Metadata

Agent and Run responses should expose enough metadata for debuggability without exposing secrets:

- Agent ID and Run ID, preferably `agent-*` and `run-*`,
- timestamps,
- latest Run summary,
- model ID/config,
- repo URL and starting ref,
- branch name,
- hot/cold workspace/container state,
- env var names only, never values,
- final assistant text for terminal Runs,
- original prompt on `GET /v1/agents/:agentId/runs/:runId`, omitted or truncated in list responses,
- `noChanges`, commit SHA, push metadata,
- structured error object when applicable.

API errors should use stable objects such as:

```json
{
  "code": "agent_busy",
  "message": "Agent already has an active run",
  "phase": "agent",
  "retryable": true
}
```

## Persistence

Use SQLite for:

- Agents,
- Runs,
- Events,
- raw Pi events,
- simplified stream events,
- container IDs,
- repo metadata,
- branch metadata,
- resolved base commit,
- commit/push metadata,
- timestamps,
- final results,
- encrypted env vars or encrypted references to env var storage.

Persist Pi session files outside workers in a host data directory or Docker volume mounted into workers.

Retain events and session files until the Agent is hard-deleted.

## Cleanup and Restart Behavior

- A background sweeper removes idle containers after `containerIdleTtlSeconds`.
- TTL starts only after Pi execution and Git finalization complete.
- TTL resets/restarts when a new Run starts.
- If the control plane restarts, reconcile containers by Docker label.
- For MVP, any Run that was active during control-plane restart should be marked `ERROR` with a clear reason such as `control_plane_restarted`.
- Hard delete removes DB rows, session files, encrypted env vars, and any current/last containers if they still exist.
- Hard delete during an active Run is allowed and should stop active work and clean up best-effort.

## Cancellation and Timeout Semantics

- Explicit user cancellation transitions the Run to `CANCELLED`.
- Cancelled Runs do not commit or push partial work.
- Run timeout transitions the Run to `ERROR`, not `CANCELLED`.
- Follow-up Runs are allowed after `ERROR` or `CANCELLED` as long as the Agent still exists.
- If the container is still hot, follow-up may continue from dirty workspace state.
- If the container is cold, follow-up resumes from durable branch/base/session state.

## Security and Operational Assumptions

- API is protected by a single static bearer token such as `PI_CLOUD_API_TOKEN`.
- The control plane mounts `/var/run/docker.sock`, which is root-equivalent and must only be used on trusted hosts.
- GitHub auth is provided via a server-configured token or Agent env vars.
- Workers use HTTPS token auth for clone/push.
- Env vars are Agent-scoped, immutable for MVP, encrypted at rest, and deleted with the Agent.
- Env var values are never returned by the API; only names may be exposed.
- Resource limits should be configurable globally and optionally per Agent: memory, CPU, pids, run timeout, and idle TTL.
- Passing `--approve` means MVP workers trust repo-local Pi resources/extensions for the Pi process. This matches Pi-native behavior for non-interactive RPC runs, but Pi Cloud must treat repo contents as trusted code/config for MVP.

## Explicitly Out of Scope for MVP

- Web UI,
- PR creation,
- artifacts/demos,
- remote desktop,
- computer use,
- MCP servers,
- multi-repo workspaces,
- no-repo Agents,
- non-GitHub providers,
- Docker-in-Docker,
- CI auto-fixing,
- prompt images,
- plan mode,
- archive/unarchive soft-delete flows,
- webhook/callback delivery,
- interactive extension UI bridging,
- per-run model override,
- mutable Agent env vars/runtime config,
- token usage endpoint,
- branch deletion on Agent deletion.
