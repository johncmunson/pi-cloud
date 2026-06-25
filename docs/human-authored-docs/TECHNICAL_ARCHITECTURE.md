# Pi Cloud Technical Architecture

This document complements `PI_CLOUD_MVP_ONE_PAGER.md`. The one-pager defines product scope and semantics; this document captures the technical shape and key implementation decisions for the MVP.

Pi Cloud is intentionally simple: a single self-hosted control plane runs durable Agent and Run records, starts disposable Docker workers, talks to Pi over RPC, and relies on GitHub branches plus persisted Pi session files as recovery points.

## Architecture Overview

```txt
Client
  │ HTTP/SSE
  ▼
Pi Cloud Control Plane (TypeScript + Express)
  ├─ SQLite via Drizzle + node:sqlite
  ├─ Dockerode over /var/run/docker.sock
  ├─ Run event sink / SSE replay
  └─ Agent data dir: sessions + control files
        │ bind mounts
        ▼
Worker Container, one per active Agent
  ├─ /workspace/repo              ephemeral checkout
  ├─ /pi-cloud/agent/sessions     persisted Pi session files
  ├─ /pi-cloud/agent/control      control-plane ⇄ extension contract
  └─ pi --mode rpc --approve      long-lived RPC process
```

The control plane owns orchestration, persistence, Docker, API, cancellation, timeouts, and event streaming. A bundled Pi lifecycle extension owns Pi-native Git lifecycle work: branch preparation, cold setup, finalization, commit creation, push, and Pi session breadcrumbs.

## Control Plane

The control plane is a Dockerized TypeScript service.

- **HTTP API**: Express.
- **Docker control**: `dockerode` against the host Docker socket.
- **Database**: SQLite through Drizzle's first-class `node:sqlite` support.
- **Process model**: single service process; no external queue for MVP.
- **Authentication**: static bearer token for `/v1/*` endpoints.
- **Health check**: unauthenticated `GET /healthz`.

SQLite should run with:

- WAL mode,
- `foreign_keys = ON`,
- a reasonable `busy_timeout`.

List endpoints return newest-first arrays without pagination for MVP.

## Durable Data Layout

The control plane uses a host data directory, for example `/var/lib/pi-cloud`:

```txt
/var/lib/pi-cloud/
  pi-cloud.sqlite
  agents/
    agent-abc123/
      sessions/
      control/
        lifecycle-loaded.json
        current.json
        runs/
          run-def456/
            request.json
            events.jsonl
            branch.json
            setup.json
            finalization.json
            error.json
```

In the worker, the Agent data is mounted at stable paths:

```txt
/pi-cloud/agent/sessions
/pi-cloud/agent/control
```

The worker checkout lives at `/workspace/repo` inside the container and is not host-mounted. It is disposable and may be lost when the worker is cleaned up.

Pi session paths are stored in SQLite relative to the Agent session root, not as host-specific absolute paths.

## Database Shape

The MVP needs these primary tables:

- `agents`
- `runs`
- `run_events`
- `env_vars`
- `worker_containers`

The schema should favor structured JSON columns for metadata that is operationally useful but not worth over-normalizing in the MVP, such as branch metadata, finalization results, worker probe output, and structured errors.

IDs use short URL-safe generated strings:

```txt
agent-<nanoid>
run-<nanoid>
```

Only one Run may be active per Agent. Enforce this at the database layer with a partial unique constraint/index for `CREATING` and `RUNNING` Runs.

## Worker Containers

Each active Agent has at most one worker container. Parallel work is achieved by creating multiple Agents.

Worker containers are long-lived idle containers, typically started with:

```bash
sleep infinity
```

The control plane uses Docker exec for:

- cloning and Git preparation owned by the control plane,
- launching the Pi RPC process,
- health/probe commands.

### Labels

Workers are discovered and reconciled via Docker labels:

```txt
pi-cloud.managed=true
pi-cloud.agent-id=<agent-id>
```

Run IDs are not stored in Docker labels because containers are Agent-scoped and may be reused across multiple Runs.

### Hot Worker Reuse

After a Run completes, a healthy worker may remain hot for the idle TTL. The default idle TTL is:

```txt
containerIdleTtlSeconds = 14400  # 4 hours
```

A hot follow-up Run reuses the same checkout and Pi RPC process, writes fresh Run metadata into the Agent control dir, and sends the next prompt over RPC.

If the hot worker or Pi process is unhealthy, the control plane removes the container and cold-resumes from GitHub plus the persisted Pi session file.

## Worker Image

The default worker image is based on Pi's Docker guidance and uses Node 24. It includes at least:

- `bash`
- `ca-certificates`
- `git`
- `ripgrep`
- a pinned Pi install
- a Git askpass helper
- the bundled Pi Cloud lifecycle extension

Workers run as a stable non-root user:

```txt
user: pi-cloud
uid/gid: 10001:10001
HOME: /home/pi-cloud
```

The lifecycle extension is baked into Pi's global extension auto-discovery path for that user:

```txt
/home/pi-cloud/.pi/agent/extensions/pi-cloud-lifecycle/index.ts
```

Pi is launched normally, relying on global extension discovery rather than `-e`:

```bash
pi --mode rpc --approve --session-dir /pi-cloud/agent/sessions
```

The control plane also applies the Agent's frozen Pi-native model configuration when launching or configuring Pi.

### Custom Worker Images

Custom worker images must derive from the default worker image and preserve the runtime contract:

- stable `pi-cloud` user and `HOME`,
- `pi`, `git`, and `bash` available,
- writable `/workspace`,
- `/pi-cloud/agent` mount compatibility,
- baked lifecycle extension still present.

Docker cannot reliably prove the original Dockerfile `FROM` at runtime, so compatibility is checked with a combination of:

1. inherited Docker image labels, for example:

   ```txt
   io.pi-cloud.worker=true
   io.pi-cloud.worker.protocol=1
   ```

2. cheap runtime probes such as `pi --version`, `git --version`, `bash --version`, and extension path existence,
3. the lifecycle extension startup handshake.

If the image is missing or unavailable, the control plane may try `docker pull`. Private registry authentication is delegated to host Docker configuration for MVP.

## Pi RPC Integration

The control plane communicates with Pi over RPC using a Docker exec stream.

Key requirements:

- exec with `Tty: false`,
- use a hijacked stream for stdin/stdout,
- demultiplex stdout and stderr,
- parse JSONL records from stdout only,
- split records only on LF (`\n`), accepting optional trailing `\r`.

Pi stderr is captured with size limits for diagnostics, but it is not normally exposed as public SSE output.

The control plane stores the active session file after Pi startup and after each Run using RPC `get_state`. On cold resume, it starts Pi with the same mounted session root and explicitly switches to the stored session file with RPC `switch_session`. This avoids relying on Pi's "most recent session" behavior.

## Lifecycle Extension

Pi Cloud's bundled lifecycle extension is part of the product path. It is loaded as a global Pi extension from the worker user's home directory.

The extension owns:

- branch naming and branch checkout,
- branch conflict checks,
- cold-container setup command execution,
- lifecycle phase/event files,
- no-change detection,
- commit message generation,
- staging and committing,
- pushing to GitHub,
- Pi session breadcrumbs via `pi.appendEntry("pi-cloud", ...)`.

The control plane owns:

- initial repository clone,
- Docker lifecycle,
- writing Run metadata into the control dir,
- watching lifecycle files,
- persisted API/SSE state,
- cancellation and timeout orchestration.

### Extension Hooks

The extension uses Pi lifecycle events roughly as follows:

- `session_start`: write `lifecycle-loaded.json` startup handshake.
- `input`: perform hard preflight gating for RPC prompts. Branch prep and setup failures write structured error metadata and return `handled` so the main agent does not run.
- `before_agent_start`: inject Pi Cloud instructions, including that the main agent must not commit or push.
- `agent_end`: finalize Git, commit at most once, and push if needed.

Preflight is idempotent per Run. If the same Run is observed twice, existing `branch.json` / `setup.json` files are honored and work is not repeated.

### Startup Handshake

For each worker boot, the control plane sets a boot identifier, for example with `PI_CLOUD_WORKER_BOOT_ID`. The extension writes:

```txt
/pi-cloud/agent/control/lifecycle-loaded.json
```

with fields such as:

```json
{
  "bootId": "...",
  "protocolVersion": 1,
  "extensionVersion": "...",
  "cwd": "/workspace/repo"
}
```

The control plane waits briefly for this handshake after Pi starts. Missing or mismatched handshake metadata marks the Run `ERROR(worker_missing_lifecycle_extension)` and the worker is removed.

## Control Directory Contract

The control dir is a stable per-Agent contract between the control plane and lifecycle extension.

Before sending a prompt, the control plane writes `current.json` and `runs/<runId>/request.json` atomically using temp-file-plus-rename semantics. Files include `runId`; the extension ignores stale files whose `runId` does not match the current Run.

Representative `current.json` fields:

```json
{
  "protocolVersion": 1,
  "agentId": "agent-...",
  "runId": "run-...",
  "coldStart": true,
  "deadlineAt": "2026-06-23T12:00:00.000Z",
  "repo": {
    "url": "https://github.com/org/repo",
    "startingRef": "main"
  },
  "branchName": "pi/example-abc123",
  "baseCommit": "...",
  "setupCommand": "pnpm install",
  "paths": {
    "repo": "/workspace/repo",
    "control": "/pi-cloud/agent/control",
    "sessions": "/pi-cloud/agent/sessions"
  }
}
```

The extension writes structured outputs under `runs/<runId>/`:

- `events.jsonl` for lifecycle progress,
- `branch.json` for branch/base metadata,
- `setup.json` for setup result and truncated logs,
- `finalization.json` for no-change/commit/push result,
- `error.json` for structured lifecycle errors.

Lifecycle event records are JSONL objects like:

```json
{"ts":"...","runId":"run-...","phase":"setup","level":"info","message":"running setup command"}
```

The control plane tails or polls these records and converts them into persisted simplified stream events.

## Git and GitHub

MVP repositories are GitHub HTTPS repositories only:

```txt
https://github.com/<owner>/<repo>
```

Reject non-HTTPS URLs, non-GitHub URLs, and URLs with userinfo.

The control plane performs the initial clone into `/workspace/repo`. Clones are full clones for MVP. Submodules are not initialized by default; repositories that need submodules can do so in the setup command.

GitHub authentication uses HTTPS token auth without embedding tokens in remote URLs. Workers receive Git authentication through exec-level environment only:

- `GIT_ASKPASS`
- `GIT_TERMINAL_PROMPT=0`
- token env used by the askpass helper

Token precedence:

1. Agent-scoped `GITHUB_TOKEN`, if present,
2. server-configured `PI_CLOUD_GITHUB_TOKEN`.

The lifecycle extension configures local Git author and committer identity from server defaults, such as:

```txt
PI_CLOUD_GIT_AUTHOR_NAME=pi-cloud[bot]
PI_CLOUD_GIT_AUTHOR_EMAIL=pi-cloud@users.noreply.github.com
```

### Branch Behavior

Pi Cloud always works on a new branch lineage for MVP.

- Explicit branch names are used exactly as provided.
- Explicit branch conflicts fail clearly.
- Auto-generated branch names use a semantic slug plus unique suffix, for example `pi/<slug>-<id>`.
- If model-based slug generation fails, use a deterministic prompt/name-derived fallback, falling back to `work` if needed.
- Auto-generated conflicts may retry with a new suffix before failing.

On cold follow-up:

- if the remote working branch exists, check it out;
- otherwise, recreate the local branch from the stored base commit and branch name.

Deleting an Agent never deletes remote branches or commits.

### Finalization

A successful Run creates at most one commit.

Finalization steps:

1. detect tracked/untracked, non-ignored changes,
2. if no changes exist, write `noChanges: true` and do not push an empty branch,
3. generate a commit message out-of-band using the Agent model,
4. fall back to a deterministic commit message on generation failure,
5. `git add -A`,
6. commit once,
7. push normally, without force-push,
8. write `finalization.json`.

If commit or push fails, the Run becomes `ERROR` with structured error metadata.

## Setup Command

Setup is owned by the lifecycle extension and runs only on cold containers.

- It runs after branch prep and before the main agent loop.
- It runs in `/workspace/repo`.
- It consumes the single Run timeout/deadline; there is no separate public setup timeout.
- Setup logs are truncated and stored in `setup.json` for debugging.

Setup failure marks the Run `ERROR` and the worker is removed rather than kept hot.

## Run Lifecycle

### First Run

1. API creates Agent and initial Run records and returns `CREATING`.
2. Background work starts; Run transitions to `RUNNING` with phases emitted as stream events.
3. Control plane starts a worker.
4. Repo is cloned into `/workspace/repo`.
5. Pi RPC is started with persisted session dir mounted.
6. Lifecycle extension handshake is verified.
7. Control plane writes Run metadata into the control dir.
8. Control plane sends the prompt over RPC.
9. Extension preflight prepares branch and runs setup if cold.
10. Main Pi agent loop executes.
11. Extension finalizes Git on `agent_end`.
12. Control plane records final result and emits `result` then `done`.
13. Healthy worker is retained for the idle TTL.

### Hot Follow-Up Run

1. Reject with `409 agent_busy` if another Run is active.
2. Reuse hot worker and existing Pi RPC process if healthy.
3. Write fresh `current.json` / `request.json`.
4. Send follow-up prompt into the same Pi session.
5. Extension verifies/prepares branch state and skips setup.
6. Finalization runs normally.

### Cold Follow-Up Run

1. Start a new worker.
2. Clone/fetch repo.
3. Check out remote working branch if it exists, otherwise recreate local branch from stored base commit.
4. Start Pi with persisted session dir.
5. Explicitly `switch_session` to the stored session file.
6. Run setup because this is a cold container.
7. Continue with the follow-up prompt and normal finalization.

## Streaming and Events

Public streaming uses Server-Sent Events. MVP event names are:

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

Simplified events are persisted in SQLite with monotonic per-Run integer sequence IDs. Public SSE `id:` values for persisted events are composite run-scoped IDs in the form `{runId}:{sequence}`, for example `run-def456:1`. `result` and `done` are persisted; heartbeats are generated only for live SSE connections, have no persisted sequence/SSE ID, and are not persisted or replayed.

`Last-Event-ID` resumes after the referenced sequence for the requested Run. For backward-compatible resume, clients may send either a numeric per-Run sequence such as `1` or a composite `{runId}:{sequence}` value. Composite IDs for a different Run, malformed IDs, and IDs that do not identify an event for the requested Run return `400 invalid_last_event_id`.

Event mapping is intentionally simple:

- Pi `text_delta` → `assistant`
- Pi `thinking_delta` → `thinking` when enabled
- Pi tool lifecycle events → `tool_call`
- lifecycle extension events → `status` or `error`
- terminal Run metadata → `result` then `done`

Thinking events are off by default. Raw Pi events may be persisted behind a debug flag with size caps, but simplified events are the public replay source.

## Timeouts and Cancellation

The default Run timeout is:

```txt
runTimeoutSeconds = 7200  # 2 hours
```

There is one Run timer. It starts when background Run processing begins and ends only after Git finalization completes or the Run otherwise reaches a terminal state.

### Timeout Before Finalization

If the timeout fires before Git finalization starts:

1. write `stop.json` with `{ runId, reason: "timeout" }`,
2. send RPC `abort`,
3. wait briefly for graceful shutdown,
4. terminate the Pi process if necessary,
5. stop/remove the worker if necessary,
6. mark the Run `ERROR(run_timeout)`,
7. do not commit or push.

### Timeout During Finalization

If finalization has already started, the control plane does not immediately abort. It allows a short grace period, about two minutes, to avoid killing mid-commit or mid-push.

The Run still ends as `ERROR(run_timeout)`, but any finalization metadata captured during grace, including a commit SHA or push result, is exposed for debuggability. If the process cannot be resolved after grace, the worker is killed and the error should make Git state uncertainty clear.

### User Cancellation

Cancellation before finalization:

- writes `stop.json` with `{ runId, reason: "cancelled" }`,
- sends RPC `abort`,
- skips commit/push,
- marks the Run `CANCELLED`.

Cancellation after finalization has started returns `409 run_not_cancellable`.

A cancelled Run is terminal and cannot be resumed directly; clients create a follow-up Run on the same Agent.

## Cleanup and Restart Behavior

A background sweeper removes idle workers after the configured idle TTL.

On control-plane startup for MVP:

- any Runs that were `CREATING` or `RUNNING` are marked `ERROR(control_plane_restarted)`,
- labeled Pi Cloud worker containers are removed best-effort.

Hard-deleting an Agent:

- stops/removes its worker best-effort,
- deletes DB rows,
- deletes Agent session/control dirs,
- deletes encrypted env var material,
- never deletes remote GitHub branches or commits.

## Secrets and Environment Variables

Agent env vars are immutable for MVP, encrypted at rest, and deleted with the Agent. API responses expose env var names only.

Use AES-256-GCM with a server-provided `PI_CLOUD_ENCRYPTION_KEY` or equivalent key material.

Worker secrets should be passed at exec time rather than placed on the long-lived idle container whenever practical. The idle `sleep infinity` container should not contain unnecessary secrets.

Env var validation should:

- require POSIX-style names,
- reserve `PI_CLOUD_*`,
- reserve Git runtime keys such as `GIT_ASKPASS` and `GIT_TERMINAL_PROMPT`,
- avoid passing the full control-plane environment to workers.

## Resource Limits and Security Assumptions

Default worker limits:

```txt
CPUs:   2
Memory: 4 GiB
PIDs:   1024
```

These are globally configurable and may be overridden per Agent within global bounds.

Security assumptions match the MVP one-pager:

- Pi Cloud is single-tenant and self-hosted.
- The control plane mounts `/var/run/docker.sock`, which is root-equivalent.
- Repositories and project-local Pi resources are trusted for MVP.
- `--approve` is intentional because RPC mode is non-interactive and cannot show Pi's trust prompt.
- Workers do not receive the Docker socket.
- Worker processes run as non-root by default.

## Configuration Surface

Representative server configuration:

```txt
PI_CLOUD_API_TOKEN
PI_CLOUD_ENCRYPTION_KEY
PI_CLOUD_DATA_DIR=/var/lib/pi-cloud
PI_CLOUD_DEFAULT_MODEL
PI_CLOUD_GITHUB_TOKEN
PI_CLOUD_WORKER_IMAGE
PI_CLOUD_CONTAINER_IDLE_TTL_SECONDS=14400
PI_CLOUD_RUN_TIMEOUT_SECONDS=7200
PI_CLOUD_GIT_AUTHOR_NAME=pi-cloud[bot]
PI_CLOUD_GIT_AUTHOR_EMAIL=pi-cloud@users.noreply.github.com
```

Configuration may grow, but MVP behavior should remain predictable from these core settings.
