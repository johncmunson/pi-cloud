**YOUR INSTRUCTIONS**

1. Read the docs for Cursor Cloud Agents API and dockerode (see the context/ folder)
2. Read the following Pi docs. Only read other docs from the index if absolutely necessary.
   - RPC Mode: /home/johnc/.local/share/pnpm/global/5/.pnpm/@earendil-works+pi-coding-agent@0.79.9_ws@8.21.0_zod@4.3.6/node_modules/@earendil-works/pi-coding-agent/docs/rpc.md
   - Pi in Docker: /home/johnc/.local/share/pnpm/global/5/.pnpm/@earendil-works+pi-coding-agent@0.79.9_ws@8.21.0_zod@4.3.6/node_modules/@earendil-works/pi-coding-agent/docs/containerization.md
   - Other Pi Docs: /home/johnc/.local/share/pnpm/global/5/.pnpm/@earendil-works+pi-coding-agent@0.79.9_ws@8.21.0_zod@4.3.6/node_modules/@earendil-works/pi-coding-agent/docs/index.md
3. Once you've grounded and oriented yourself, engage in a brainstorming session with me and help me refine the design that is proposed in this one-pager by asking clarifying questions. For each question, provide your recommendation. Use a markdown table when proposing questions that has three columns (#, Question, Recommendation). Note: Your questioning should be focused on helping me refine the product shape, the product requirements, and the overall control flow. Let's try to avoid discussing technical implmentation details for the time being.

The design in this document I think is a good start and it is directionally correct, but don't treat it as gospel. Nothing is set in stone at this point.

---

# Pi Cloud One-Pager

## Vision

Pi Cloud is a simple, open-source, self-hostable control plane for running Pi coding-agent sessions in isolated Docker containers. It is loosely inspired by the Cursor Cloud Agents API, but it should prefer Pi terminology and patterns where they fit better. The goal is a practical proof-of-concept: launch a cloud-like Pi agent against a GitHub repo, stream its progress, persist its session state, and let it push a branch when done.

## Product Shape

- **Single-tenant and self-hosted**: run by one user/team on trusted infrastructure.
- **TypeScript + Express API**: a small HTTP API with Cursor-inspired nouns such as `agents` and `runs`.
- **Dockerized control plane**: the Express app itself runs in Docker and uses `dockerode` to talk to the host Docker daemon.
- **Isolated workers**: each active Agent runs in its own Docker container. Parallel agents mean parallel containers.
- **Pi-powered execution**: workers run `pi --mode rpc`; the control plane communicates with Pi over JSONL RPC.
- **Minimal default worker image**: based on Pi’s Docker guidance: Node image plus `bash`, `ca-certificates`, `git`, `ripgrep`, and a pinned Pi install. Custom worker images should derive from this image and keep `pi`, `git`, `bash`, and `/workspace` available.

## Core Concepts

- **Agent**: durable top-level object representing a Pi session, repo, branch metadata, persisted session file, and current/last worker container.
- **Run**: one prompt execution on an Agent. Only one Run may be active per Agent; concurrent work is achieved by creating multiple Agents.
- **Worker container**: disposable runtime for an active Agent. It contains the working checkout and live Pi RPC process.
- **Pi session state**: durable JSONL session data stored outside the worker container via `--session-dir`. It survives container cleanup and is only discarded when the user deletes the Agent.
- **Workspace**: cloned repo filesystem inside the worker. It is TTL-managed and considered ephemeral; GitHub branches are the source of truth for code after cleanup.

## Lifecycle of an agent's first run

1. Client creates an Agent with a repo URL, starting ref, prompt, model/provider config, optional env vars, and optional worker image.
2. Control plane creates Agent and initial Run records in SQLite.
3. Worker manager starts or reuses a Docker container for the Agent.
4. Repo is cloned into `/workspace/repo`.
5. Pi starts in RPC mode in the repo directory, with the persisted session directory mounted.
6. Control plane sends the prompt over Pi RPC and streams events to clients via SSE.
7. On `before_agent_start`, a bundled Pi Cloud core extension handles creating a new branch with a semantic name (based on the user prompt) and switching to it.
8. Pi performs the coding task using its normal tools and session semantics.
9. On `agent_end`, a bundled Pi Cloud core extension handles Git finalization:
   - detects changes,
   - uses the active model and last assistant message/diff context to generate a thoughtful commit message,
   - stages, commits, and pushes to GitHub,
   - writes structured result JSON for the control plane.
10. Control plane records the terminal Run result, including branch/commit/push metadata.
11. Worker container is retained for the configured idle TTL, or removed immediately if TTL is `0`.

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

Streaming should use SSE with simplified Cursor-inspired event names: `status`, `assistant`, `thinking`, `tool_call`, `result`, `error`, and `done`. Raw Pi events may also be persisted for debugging/replay.

## Persistence and Cleanup

- Use **SQLite** for Agents, Runs, Events, container IDs, repo/branch metadata, timestamps, and final results.
- Use Docker labels for reconciliation and cleanup.
- Persist Pi session files outside workers, preferably in a host data directory or Docker volume mounted into workers.
- A background sweeper removes idle containers after `containerIdleTtlSeconds`; TTL starts only after Pi and Git finalization complete and it resets/restarts when there are new runs.
- If the control plane restarts, it reconciles containers by label and marks previously running Runs as `ERROR` or `UNKNOWN` for the MVP.

## Security and Operational Assumptions

- API is protected by a single static bearer token, e.g. `PI_CLOUD_API_TOKEN`.
- Control plane mounts `/var/run/docker.sock`, which is root-equivalent and must only be used on trusted hosts.
- GitHub auth is provided via a token, either server-configured or per-agent env var, and workers use HTTPS token auth for clone/push.
- Resource limits should be configurable globally and optionally per Agent: memory, CPU, pids, run timeout, and idle TTL.
- Because we allow agents to be resumed, even after the original container has been cleaned up due to TLL, this means that per-agent env vars need to be persisted and encrypted.
- Pi Cloud should support a global default model. It should also be possible to scope model at the agent level. If the global default is not set, then model should be required when creating an agent.

## Explicitly Out of Scope for MVP

PR creation, artifacts/demos, remote desktop, computer use, MCP servers, multi-repo workspaces, Docker-in-Docker, CI auto-fixing, prompt images, archive/unarchive, interactive extension UI bridging, and no-repo agents.

## Additional Notes

There are three different scenarios that are important to account for and handle gracefully:

1. An agent's first run - this scenario is describe in detail above
2. A follow-up agent run using a hot container - By "hot", I mean a container that is still around from the previous run because it has not hit the idle TTL limit yet
3. A follow-up agent run after TTL has been reached - Need to make sure the container boots up using the pre-existing branch that was created during the first run and pushed to GitHub. Also, need to make sure the original env vars are injected.
