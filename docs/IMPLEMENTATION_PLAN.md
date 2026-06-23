# Pi Cloud MVP Implementation Plan

This plan complements `PI_CLOUD_MVP_ONE_PAGER.md` and `TECHNICAL_ARCHITECTURE.md`. It breaks MVP delivery into a linear sequence of phases. Each phase should leave the system in a runnable, testable state and should avoid building behavior that contradicts the one-pager semantics.

## Phase Gate Principles

- Keep the control plane runnable after every phase.
- Build durable state before orchestration that depends on it.
- Build fake/mock seams before real Docker/Pi integration so behavior is testable.
- Treat GitHub branch state, SQLite records, persisted Pi sessions, and stream events as the primary acceptance surfaces.
- Do not add out-of-scope features while filling MVP gaps.

---

## Phase 1 — Project Foundation and Local Developer Loop

### Goal

Create the service skeleton, build/test tooling, local configuration loading, and enough structure for the rest of the MVP to be implemented incrementally.

### Deliverables

- TypeScript project scaffold for the control plane.
- Express app with unauthenticated `GET /healthz`.
- Central config module for required and optional `PI_CLOUD_*` settings.
- Structured logging with request IDs and run/agent correlation fields.
- Test framework setup with unit and integration test categories.
- Basic Dockerfile / compose file for running the control plane locally.
- Internal module boundaries for:
  - HTTP API,
  - persistence,
  - run orchestration,
  - Docker/worker management,
  - Pi RPC,
  - SSE/event sink,
  - secrets.

### Acceptance Criteria

- `GET /healthz` returns `200` without authentication.
- The service fails fast with clear errors for missing required configuration.
- The service can be started locally inside Docker with a mounted data directory.
- Tests and lint/typecheck run from a single documented command.
- Runtime logs include enough context to debug startup and request handling.

### Testing Plan / Test Cases

- Unit: config parser accepts valid env vars and rejects invalid required values.
- Unit: default values match the architecture document, including idle TTL and run timeout.
- Integration: control plane starts with a temporary data dir and serves `/healthz`.
- Integration: `/v1/*` routes are not accidentally exposed before auth is implemented.
- CI/local check: typecheck, lint, and tests pass from a clean checkout.

### Handoff to Next Phase

The service is runnable, but not yet durable. Phase 2 adds SQLite persistence, migrations, IDs, and secret storage that later API and worker phases depend on.

---

## Phase 2 — Durable Persistence, IDs, and Secret Handling

### Goal

Implement the SQLite-backed durable model that all later orchestration relies on.

### Deliverables

- SQLite initialization with WAL mode, `foreign_keys = ON`, and `busy_timeout`.
- Drizzle schema and migrations for:
  - `agents`,
  - `runs`,
  - `run_events`,
  - optional raw Pi events table or debug-ready shape,
  - `env_vars`,
  - `worker_containers`.
- URL-safe `agent-*` and `run-*` ID generation.
- Partial unique index enforcing at most one active Run per Agent.
- Agent data directory creation under `PI_CLOUD_DATA_DIR`.
- AES-256-GCM encryption/decryption for Agent-scoped env vars.
- Repository interfaces for all core records.
- Startup reconciliation primitive that can mark active Runs as `ERROR(control_plane_restarted)`.

### Acceptance Criteria

- Schema supports all MVP durable statuses: `CREATING`, `RUNNING`, `FINISHED`, `ERROR`, `CANCELLED`.
- Active-run uniqueness is enforced by SQLite, not only application logic.
- Agent env var values are encrypted at rest and never returned through repository read models by default.
- Agent deletion can cascade or transactionally remove dependent DB rows.
- Data directory paths for sessions/control files are deterministic from Agent ID.
- Startup reconciliation can be called idempotently.

### Testing Plan / Test Cases

- Unit: generated IDs have correct prefixes and are URL-safe.
- Unit: env var encryption round-trips and produces different ciphertext for the same plaintext.
- Unit: invalid env var names and reserved names are rejected.
- Integration: migrations apply to an empty database and can be re-run safely.
- Integration: inserting two active Runs for one Agent fails with the expected constraint error.
- Integration: terminal Runs do not block creation of a new active Run.
- Integration: active Runs are marked `ERROR(control_plane_restarted)` on startup reconciliation.
- Security check: env var plaintext does not appear in SQLite rows or serialized API models.

### Handoff to Next Phase

Durable records now exist. Phase 3 exposes them through the authenticated MVP HTTP API with stubbed background execution.

---

## Phase 3 — Authenticated API Surface with Stub Run Execution

### Goal

Implement the MVP REST contract and response shapes before real workers exist, using a stub orchestrator to exercise persistence and API semantics.

### Deliverables

- Static bearer token middleware for `/v1/*`.
- Stable JSON error response format with `code`, `message`, optional `phase`, and `retryable`.
- Request validation for:
  - `POST /v1/agents`,
  - `POST /v1/agents/:agentId/runs`,
  - cancellation endpoint.
- MVP endpoints:
  - `POST /v1/agents`,
  - `GET /v1/agents`,
  - `GET /v1/agents/:agentId`,
  - `DELETE /v1/agents/:agentId`,
  - `POST /v1/agents/:agentId/runs`,
  - `GET /v1/agents/:agentId/runs`,
  - `GET /v1/agents/:agentId/runs/:runId`,
  - `GET /v1/agents/:agentId/runs/:runId/stream`,
  - `POST /v1/agents/:agentId/runs/:runId/cancel`.
- Stub background runner that transitions Runs through `CREATING` → `RUNNING` → terminal state without Docker.
- Agent and Run response mappers that expose metadata but never secrets.
- Newest-first list behavior for MVP list endpoints.

### Acceptance Criteria

- Unauthenticated `/v1/*` requests return `401`.
- Valid `POST /v1/agents` creates an Agent plus initial Run and returns quickly while the Run is `CREATING` or shortly after promoted by the stub runner.
- Follow-up Run creation returns `409 agent_busy` when an active Run already exists.
- Agent creation follows model rules: explicit model or configured global default.
- Repo URL validation rejects non-GitHub, non-HTTPS, and userinfo URLs.
- Delete Agent removes DB records and agent data dirs best-effort.
- API responses expose env var names only.

### Testing Plan / Test Cases

- API: `/healthz` does not require auth; `/v1/agents` does.
- API: create Agent with explicit model succeeds when no global default exists.
- API: create Agent without model succeeds when global default exists and freezes resolved model.
- API: create Agent without model fails when no global default exists.
- API: invalid repo URLs fail with stable validation errors.
- API: explicit branch name is stored exactly as provided.
- API: follow-up Run cannot override model, branch, or env vars.
- API: `409 agent_busy` is returned for concurrent active Runs.
- API: list endpoints are newest-first.
- API: deleted Agents return `404` and their data directory is removed.

### Handoff to Next Phase

The external contract and durable data are in place. Phase 4 replaces the stub runner's environment with real worker image and Docker container management.

---

## Phase 4 — Worker Image and Docker Container Management

### Goal

Build the default worker runtime and the control-plane worker manager, independent of Pi RPC and Git finalization.

### Deliverables

- Default worker image based on the architecture requirements:
  - Node runtime,
  - `bash`, `ca-certificates`, `git`, `ripgrep`,
  - pinned Pi install,
  - Git askpass helper,
  - `pi-cloud` user `10001:10001`,
  - writable `/workspace`,
  - baked lifecycle extension placeholder/path,
  - worker compatibility labels.
- Dockerode worker manager for:
  - creating Agent-scoped idle containers,
  - mounting `/pi-cloud/agent/sessions` and `/pi-cloud/agent/control`,
  - applying CPU/memory/PID limits,
  - labeling containers,
  - Docker exec with stdout/stderr capture,
  - probing image/container compatibility,
  - removing containers best-effort.
- `worker_containers` persistence updates.
- Startup reconciliation that discovers/removes labeled Pi Cloud containers.
- Configurable default and per-Agent worker image/resource limits within global bounds.

### Acceptance Criteria

- Worker containers are labeled with `pi-cloud.managed=true` and `pi-cloud.agent-id=<agent-id>`.
- A worker starts as `pi-cloud` user and can write to `/workspace` and mounted Agent control/session dirs.
- The control plane can exec `bash`, `git`, and `pi --version` in the worker.
- Missing incompatible custom images fail before Run execution with a structured worker error.
- Resource limits are applied to containers.
- Reconciliation can remove orphaned labeled workers after a control-plane restart.

### Testing Plan / Test Cases

- Unit: resource-limit validation rejects values above configured global bounds.
- Unit: worker label set is stable and complete.
- Integration Docker: create/probe/remove a worker with a temporary Agent data dir.
- Integration Docker: mounted session/control dirs are visible and writable by UID/GID `10001`.
- Integration Docker: worker has no Docker socket mounted.
- Integration Docker: incompatible custom image fails probe with `worker_image_incompatible`.
- Integration Docker: reconciliation removes labeled workers and ignores unlabeled containers.

### Handoff to Next Phase

Real disposable workers can now be started and probed. Phase 5 adds clone/cold workspace preparation and the control directory files that Pi lifecycle code will consume.

---

## Phase 5 — Repository Clone, Cold Workspace Prep, and Control Directory Contract

### Goal

Prepare worker workspaces and Agent control files deterministically so Pi and the lifecycle extension can operate against a known contract.

### Deliverables

- GitHub HTTPS clone into `/workspace/repo` using token-based askpass.
- Default branch resolution when `startingRef` is omitted.
- Resolved base commit capture.
- Cold follow-up checkout logic:
  - checkout remote working branch if it exists,
  - otherwise recreate local branch from stored base commit and branch name.
- Atomic writing of:
  - `/pi-cloud/agent/control/current.json`,
  - `/pi-cloud/agent/control/runs/<runId>/request.json`.
- Control dir cleanup/initialization for each Run without deleting prior Run records.
- Lifecycle event file polling/tailing utility for `events.jsonl`.
- Git auth environment construction with correct token precedence.

### Acceptance Criteria

- First Run cold prep clones the requested repo and records resolved starting ref/base commit.
- Omitted `startingRef` resolves to the repository default branch.
- Tokens are not embedded in Git remotes or logs.
- `current.json` and `request.json` match the protocol fields expected by the architecture document.
- File writes are atomic enough that the extension never observes partial JSON.
- Cold follow-up can reconstruct a local branch from base commit when no remote branch exists.

### Testing Plan / Test Cases

- Unit: GitHub URL parser extracts owner/repo and rejects invalid forms.
- Unit: askpass environment redacts token values from logs/errors.
- Unit: control JSON writer uses temp-file-plus-rename and includes correct `runId`.
- Integration Docker/Git: clone a GitHub HTTPS fixture repository into `/workspace/repo`.
- Integration Docker/Git: omitted `startingRef` records default branch and base commit.
- Integration Docker/Git: explicit nonexistent starting ref fails with structured Git error.
- Integration Docker/Git: cold follow-up checks out existing remote branch.
- Integration Docker/Git: no-remote-branch follow-up recreates local branch from stored base commit.

### Handoff to Next Phase

Workers can now host a prepared checkout and control files. Phase 6 starts Pi in RPC mode, verifies lifecycle extension loading, and persists session state.

---

## Phase 6 — Pi RPC Process, Session Persistence, and Lifecycle Handshake

### Goal

Integrate the control plane with `pi --mode rpc --approve` inside the worker and establish durable Pi session handling.

### Deliverables

- Docker exec launch of Pi with:
  - `Tty: false`,
  - hijacked stdin/stdout stream,
  - JSONL parsing from stdout only,
  - bounded stderr capture,
  - `--mode rpc --approve --session-dir /pi-cloud/agent/sessions`,
  - frozen Agent model configuration.
- RPC client abstraction for sending prompts and control methods.
- Session discovery/persistence using RPC `get_state`.
- Cold resume session switching using RPC `switch_session`.
- Worker boot ID environment and lifecycle startup handshake verification via `lifecycle-loaded.json`.
- Pi process health probe for hot worker reuse.
- Raw event persistence behind a debug flag or size-capped internal path.

### Acceptance Criteria

- Pi starts in the prepared repo directory and uses the mounted session directory.
- The control plane verifies the lifecycle extension handshake before sending a prompt.
- Missing or mismatched handshake fails the Run with `worker_missing_lifecycle_extension` and removes the worker.
- JSONL parsing handles partial chunks, multiple records per chunk, LF delimiters, and optional trailing `\r`.
- The active session path is stored relative to the Agent session root.
- Hot worker reuse confirms that both the container and Pi process are healthy.

### Testing Plan / Test Cases

- Unit: JSONL parser handles chunk boundaries and malformed records with useful diagnostics.
- Unit: stderr capture truncates large output and preserves tail diagnostics.
- Unit: session path normalization rejects paths outside the Agent session root.
- Integration Docker/Pi: start Pi RPC in a prepared fixture repo and receive a valid state response.
- Integration Docker/Pi: lifecycle handshake file appears with matching boot ID and protocol version.
- Integration Docker/Pi: missing extension path causes `worker_missing_lifecycle_extension`.
- Integration Docker/Pi: `get_state` stores a relative session file path.
- Integration Docker/Pi: cold restart can `switch_session` to the stored session file.

### Handoff to Next Phase

The control plane can now run Pi and maintain session state. Phase 7 implements the bundled lifecycle extension behavior that makes branch prep, setup, and finalization Pi-native.

---

## Phase 7 — Bundled Lifecycle Extension: Branch Prep, Setup, and Git Finalization

### Goal

Implement the product-critical lifecycle extension and its file contract with the control plane.

### Deliverables

- Global Pi extension at `/home/pi-cloud/.pi/agent/extensions/pi-cloud-lifecycle/index.ts`.
- `session_start` handshake writing `lifecycle-loaded.json`.
- `input` preflight that is idempotent per Run and writes structured errors when it handles a failure.
- Branch preparation:
  - explicit branch conflict checks,
  - model-assisted slug generation for automatic branches,
  - deterministic branch fallback,
  - auto-generated conflict retry with new suffix,
  - checkout/switch to working branch,
  - `branch.json` output.
- Cold setup command execution after branch prep:
  - run only on cold containers,
  - consume the Run deadline,
  - truncate logs,
  - write `setup.json`.
- `before_agent_start` instruction injection telling the main agent not to commit or push.
- `agent_end` finalization:
  - detect tracked/untracked non-ignored changes,
  - no-change metadata,
  - model-assisted commit message generation,
  - deterministic commit message fallback,
  - `git add -A`, one commit, normal push,
  - `finalization.json` output.
- Lifecycle `events.jsonl` progress records.
- `pi.appendEntry("pi-cloud", ...)` breadcrumbs.

### Acceptance Criteria

- Branch prep runs before the main agent begins coding.
- Setup runs once per cold container and is skipped on hot follow-ups.
- Main agent instructions explicitly prohibit committing and pushing.
- Successful Runs produce at most one commit.
- No-change Runs are terminal successes with `noChanges: true` and no commit SHA.
- Explicit branch conflicts fail clearly and do not silently rename the branch.
- Commit/push failures write structured error metadata that the control plane can convert to `ERROR`.
- Extension outputs are idempotent if the same Run is observed twice.

### Testing Plan / Test Cases

- Unit/extension: deterministic branch slug fallback handles empty/invalid prompts and uses `work` fallback.
- Unit/extension: explicit branch conflict returns the expected structured error.
- Unit/extension: existing `branch.json` causes preflight to skip duplicate branch creation.
- Integration Docker/Pi/Git: first Run creates and checks out an auto branch.
- Integration Docker/Pi/Git: setup command creates a marker file and writes truncated logs.
- Integration Docker/Pi/Git: hot follow-up does not rerun setup.
- Integration Docker/Pi/Git: no-change finalization writes `noChanges: true` and does not push an empty branch.
- Integration Docker/Pi/Git: changed workspace produces exactly one commit and pushes branch.
- Integration Docker/Pi/Git: commit message fallback is used when model generation fails.
- Integration Docker/Pi/Git: push failure marks lifecycle error with phase `git_finalization`.

### Handoff to Next Phase

Pi now performs the branch/setup/finalization lifecycle. Phase 8 wires the full run orchestrator and public SSE stream around these events.

---

## Phase 8 — End-to-End Run Orchestration and Streaming

### Goal

Replace stub execution with the complete Run lifecycle and make progress/results observable through durable SSE replay.

### Deliverables

- Background Run processor for first Runs and follow-up Runs.
- Durable status transitions:
  - `CREATING` on creation,
  - `RUNNING` when background work starts,
  - `FINISHED`, `ERROR`, or `CANCELLED` only at terminal completion.
- Phase/status event emission for:
  - worker startup,
  - cloning,
  - setup,
  - starting Pi,
  - branch preparation,
  - agent execution,
  - git finalization,
  - cleanup/idle retention.
- Simplified public event mapping:
  - `assistant`,
  - `thinking` when enabled,
  - `tool_call`,
  - `status`,
  - `error`,
  - `result`,
  - `done`.
- SQLite-backed event sink with monotonic per-Run sequence IDs.
- SSE endpoint with:
  - live streaming,
  - replay from persisted events,
  - `Last-Event-ID` handling,
  - heartbeat generation for live clients.
- Terminal result extraction from Pi state and lifecycle `finalization.json` / `error.json`.
- Worker idle-retention after healthy terminal Runs.

### Acceptance Criteria

- `POST /v1/agents` returns before the Run completes while work continues in the background.
- A disconnected client does not affect Run execution.
- Connecting to a terminal Run stream replays persisted events and then emits `done`.
- `result` and `done` are persisted exactly once per Run.
- `Last-Event-ID` resumes from the next event for the same Run and rejects IDs for other Runs.
- Terminal failures emit useful `error`, then terminal `result`, then `done`.
- Public events do not leak secrets or raw stderr by default.

### Testing Plan / Test Cases

- Unit: event sink assigns monotonic sequence IDs per Run under concurrent writes.
- Unit: Pi event mapper suppresses thinking events unless enabled.
- Unit: terminal result builder handles commit, no-change, and lifecycle error outcomes.
- API/SSE: live stream receives status, assistant/tool events, result, and done in order.
- API/SSE: replay after completion returns all persisted events followed by done behavior.
- API/SSE: `Last-Event-ID` resumes without duplicates.
- API/SSE: invalid `Last-Event-ID` returns `400 invalid_last_event_id`.
- Integration E2E: create Agent against fixture repo, observe full stream, and verify final Run response includes branch metadata and commit/no-change result.

### Handoff to Next Phase

The core first-Run path is complete. Phase 9 adds follow-up semantics, hot/cold resume behavior, no-change branch lineage edge cases, and Agent deletion completeness.

---

## Phase 9 — Follow-Up Runs, Hot/Cold Resume, No-Changes Lineage, and Deletion

### Goal

Finish Agent lineage behavior beyond the first Run, including retained workers, cold reconstruction, and hard delete semantics.

### Deliverables

- Hot follow-up flow:
  - active Run guard,
  - health check existing worker/Pi process,
  - reuse checkout and Pi session,
  - skip setup,
  - send follow-up prompt.
- Cold follow-up flow:
  - start fresh worker,
  - clone/fetch repo,
  - checkout remote working branch or recreate local branch from base commit,
  - start Pi and `switch_session`,
  - rerun setup once for the cold container.
- No-change lineage handling:
  - first no-change Run stores branch name and base commit without pushing empty branch,
  - later no-change after prior pushed commits preserves branch metadata.
- Worker idle TTL sweeper:
  - starts TTL after finalization,
  - resets on new Run,
  - removes idle containers and clears hot metadata.
- Hard-delete implementation:
  - stop active work best-effort,
  - remove current/last worker if present,
  - delete DB rows,
  - delete session/control dirs,
  - delete encrypted env material,
  - never delete remote branch/commits.

### Acceptance Criteria

- Follow-up Runs cannot be created while another Run for the Agent is active.
- Hot follow-ups reuse the same worker and do not rerun setup.
- Cold follow-ups preserve Pi conversation state via stored session file.
- Cold follow-ups after first no-change Run recreate the local branch from stored base commit.
- Dirty unpushed state from `ERROR`/`CANCELLED` may be used only while the worker remains hot; cold resume uses durable Git/session state.
- Idle workers are removed after TTL and not before finalization completes.
- Deleting an Agent during an active Run stops work and removes local durable state best-effort.

### Testing Plan / Test Cases

- Integration E2E: hot follow-up keeps same container ID and skips setup marker increment.
- Integration E2E: cold follow-up after TTL uses a new container and switches to stored Pi session.
- Integration E2E: first Run no-change does not push branch; follow-up creates branch locally from base commit and can later push a commit.
- Integration E2E: no-change after an existing pushed branch leaves branch intact and records no new commit.
- Integration E2E: active Run guard returns `409 agent_busy` under concurrent follow-up requests.
- Integration Docker: idle sweeper removes hot worker only after TTL and finalization.
- Integration API: hard delete removes DB rows and data dirs and returns `404` for later reads.
- Integration API/Docker: delete during active Run removes worker best-effort and leaves no labeled container for the Agent.

### Handoff to Next Phase

Agent lineage and worker retention are implemented. Phase 10 completes operational control: cancellation, timeouts, restart behavior, and failure hardening.

---

## Phase 10 — Cancellation, Timeouts, Restart Reconciliation, and Failure Hardening

### Goal

Make failure modes predictable and align terminal states with the MVP semantics.

### Deliverables

- One Run timeout covering setup, agent work, and finalization.
- Timeout before finalization:
  - write `stop.json`,
  - send RPC `abort`,
  - terminate Pi/worker if needed,
  - mark `ERROR(run_timeout)`,
  - skip commit/push.
- Timeout during finalization:
  - detect finalization has started,
  - allow short grace period,
  - expose any captured commit/push metadata,
  - mark `ERROR(run_timeout)` with Git uncertainty if needed.
- User cancellation endpoint:
  - cancellable before finalization,
  - `409 run_not_cancellable` after finalization starts,
  - terminal `CANCELLED`,
  - no commit/push for pre-finalization cancellation.
- Control-plane startup behavior:
  - mark `CREATING`/`RUNNING` Runs `ERROR(control_plane_restarted)`,
  - remove labeled workers best-effort.
- Structured error taxonomy for worker, git, lifecycle, rpc, validation, timeout, cancellation, and restart failures.
- Log and event redaction pass for secrets and tokens.

### Acceptance Criteria

- Cancelled Runs never commit or push partial work when cancellation occurs before finalization.
- Timeout before finalization is `ERROR`, not `CANCELLED`.
- Cancellation after finalization has started is rejected with `409 run_not_cancellable`.
- Startup reconciliation is idempotent and leaves no active Runs from before restart.
- All terminal failure paths emit `error`, terminal `result`, and `done`.
- Workers are removed on setup failure, missing lifecycle extension, timeout kill, and startup reconciliation.
- Error responses are stable enough for clients to branch on `code`.

### Testing Plan / Test Cases

- Unit: timeout state machine chooses correct action before vs during finalization.
- Unit: cancellation state machine rejects terminal Runs and finalizing Runs.
- Unit: error mapper produces stable public codes and phases.
- Integration E2E: cancel during agent execution results in `CANCELLED` and no pushed commit.
- Integration E2E: cancel during finalization returns `409 run_not_cancellable`.
- Integration E2E: run timeout before finalization marks `ERROR(run_timeout)` and removes worker.
- Integration E2E: timeout during finalization records available finalization metadata and reports uncertainty if worker is killed.
- Integration restart: active Runs are marked `ERROR(control_plane_restarted)` and labeled containers are removed.
- Security regression: logs, persisted events, API errors, and setup/finalization diagnostics do not include GitHub token values.

### Handoff to Next Phase

Core behavior is feature-complete. Phase 11 validates the system as an MVP deliverable and prepares packaging/documentation.

---

## Phase 11 — MVP Validation, Packaging, and Release Readiness

### Goal

Prove that the MVP works end to end on trusted self-hosted infrastructure and package it for repeatable use.

### Deliverables

- End-to-end test suite covering the complete happy path and major failure paths.
- Fixture repositories and test harness documentation.
- Production Docker image for the control plane.
- Published/default worker image or reproducible worker image build.
- Example deployment configuration:
  - Docker Compose,
  - mounted `/var/run/docker.sock`,
  - mounted data dir,
  - required environment variables.
- API usage examples for:
  - create Agent,
  - stream Run,
  - create follow-up Run,
  - cancel Run,
  - delete Agent.
- Operational runbook for:
  - data directory backup/restore,
  - worker cleanup,
  - common Git/Pi/Docker errors,
  - rotating API/GitHub/encryption secrets.
- Final MVP scope audit against the one-pager's out-of-scope list.

### Acceptance Criteria

- A fresh operator can start Pi Cloud, create an Agent, stream progress, and observe a pushed branch/commit using only the documented setup.
- API examples match actual request/response shapes.
- The release image uses the expected default configuration and exposes only intended ports/volumes.
- Re-running E2E tests leaves no unexpected Pi Cloud containers or test branches except those intentionally retained for assertions.
- No out-of-scope feature work is required to satisfy MVP acceptance.
- Known limitations are documented rather than hidden.

### Testing Plan / Test Cases

- E2E: first Run against a fixture GitHub repo modifies code, commits once, pushes branch, emits complete SSE stream, and returns final metadata.
- E2E: first Run with no changes stores branch/base metadata and emits successful no-change result.
- E2E: hot follow-up and cold follow-up both preserve session/branch lineage.
- E2E: setup command success and failure paths behave as specified.
- E2E: branch conflict, push failure, timeout, cancellation, and control-plane restart have stable terminal outcomes.
- Packaging: control-plane image starts with documented compose file and mounted Docker socket.
- Packaging: default worker image passes compatibility probes.
- Operational: cleanup command or documented procedure removes idle/orphaned workers safely.

---

## Suggested MVP Completion Checklist

Before calling the MVP complete, verify:

- All documented endpoints exist and match the MVP request/response semantics.
- All durable Run statuses and public SSE event names are implemented.
- One Agent maps to one branch lineage and immutable model/runtime/env configuration.
- First Run, hot follow-up, and cold follow-up all work.
- Pi session files survive worker cleanup and are deleted on hard Agent delete.
- Git finalization creates at most one commit and handles no-change Runs as successful.
- Cancellation, timeout, restart, and deletion semantics match the one-pager.
- Secrets are encrypted at rest and never returned or logged in plaintext.
- Worker containers are labeled, reconciled, resource-limited, and isolated from the Docker socket.
