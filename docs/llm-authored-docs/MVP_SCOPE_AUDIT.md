# Final MVP Scope Audit

This audit compares the implemented release path with `PI_CLOUD_MVP_ONE_PAGER.md`.

## In-scope MVP capabilities

- API-only TypeScript/Express control plane with `/healthz` and authenticated `/v1/*` routes.
- Durable SQLite Agents, Runs, stream events, env vars, worker metadata, and restart reconciliation.
- Static bearer auth, stable JSON API errors, newest-first list endpoints.
- One active Run per Agent enforced by SQLite.
- Agent-scoped immutable repo/model/runtime/env configuration.
- GitHub HTTPS repository validation and token-based Git auth without embedding tokens in remotes.
- Disposable Docker workers with labels, resource limits, compatibility probes, non-root worker user, no Docker socket mounted into workers.
- Persisted Pi session directory outside workers.
- Pi RPC launch with lifecycle handshake, session persistence, and cold session switching.
- Bundled lifecycle extension for branch prep, setup, agent instructions, finalization, no-change handling, one commit attempt, and push.
- First Run, hot follow-up, cold follow-up, no-change lineage, and idle worker TTL.
- Durable SSE replay with `status`, `assistant`, optional `thinking`, `tool_call`, `result`, `error`, `done`, and live `heartbeat`.
- Cancellation, timeout, hard delete, and startup restart behavior.
- Secret redaction for public API/events/loggable diagnostics and encrypted env vars at rest.
- Production control-plane Dockerfile, reproducible worker image Dockerfile, compose deployment, API examples, E2E harness, and operations runbook.

## Out-of-scope list verification

The MVP intentionally does **not** implement:

- web UI,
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

The test harness may delete its own fixture branches during cleanup, but product Agent deletion still never deletes remote branches or commits.

## Known limitations to document for operators

- Pi Cloud is single-tenant and trusted-infrastructure only; mounting `/var/run/docker.sock` is root-equivalent.
- RPC mode uses `--approve` so trusted repo-local Pi resources can load non-interactively.
- E2E tests require a real GitHub fixture, model access, Docker, and Pi worker image; they are opt-in.
- Timeout during `git_finalization` can leave Git state uncertain if the grace period expires before commit/push state is fully observed.
- Encryption key rotation is documented as an offline/manual operation; no online re-encrypt endpoint exists in the MVP.
- Agent-scoped env vars and runtime config are immutable; rotate or change them by creating a new Agent.
