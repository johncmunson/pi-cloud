# Pi Cloud MVP API Examples

Set shared variables:

```bash
export PI_CLOUD_URL=http://127.0.0.1:3000
export PI_CLOUD_API_TOKEN=replace-with-your-token
export GITHUB_TOKEN=github_pat_with_repo_access
```

All `/v1/*` requests require:

```bash
-H "Authorization: Bearer $PI_CLOUD_API_TOKEN"
```

## Create an Agent and initial Run

```bash
curl -sS -X POST "$PI_CLOUD_URL/v1/agents" \
  -H "Authorization: Bearer $PI_CLOUD_API_TOKEN" \
  -H 'Content-Type: application/json' \
  -d @- <<JSON
{
  "name": "docs example",
  "repo": {
    "url": "https://github.com/OWNER/REPO",
    "startingRef": "main"
  },
  "prompt": {
    "text": "Update the README with one short troubleshooting tip."
  },
  "model": "provider/model-id",
  "branchName": "pi/docs-example-001",
  "envVars": {
    "GITHUB_TOKEN": "$GITHUB_TOKEN"
  },
  "setupCommand": "npm install",
  "workerImage": "pi-cloud-worker:latest",
  "resourceLimits": {
    "cpus": 2,
    "memoryBytes": 4294967296,
    "pids": 1024,
    "runTimeoutSeconds": 7200,
    "containerIdleTtlSeconds": 14400
  }
}
JSON
```

Selected response fields:

```json
{
  "agent": {
    "id": "agent-...",
    "name": "docs example",
    "repo": {
      "url": "https://github.com/OWNER/REPO",
      "startingRef": "main",
      "resolvedStartingRef": "refs/heads/main"
    },
    "branch": {
      "name": "pi/docs-example-001",
      "isExplicit": true,
      "baseCommit": "..."
    },
    "model": "provider/model-id",
    "setupCommand": "npm install",
    "workerImage": "pi-cloud-worker:latest",
    "resourceLimits": {
      "cpus": 2,
      "memoryBytes": 4294967296,
      "pids": 1024,
      "runTimeoutSeconds": 7200,
      "containerIdleTtlSeconds": 14400
    },
    "envVars": ["GITHUB_TOKEN"],
    "envVarNames": ["GITHUB_TOKEN"],
    "worker": { "hot": false },
    "latestRun": {
      "id": "run-...",
      "agentId": "agent-...",
      "status": "CREATING",
      "createdAt": "2026-06-23T12:00:00.000Z",
      "updatedAt": "2026-06-23T12:00:00.000Z"
    },
    "createdAt": "2026-06-23T12:00:00.000Z",
    "updatedAt": "2026-06-23T12:00:00.000Z"
  },
  "run": {
    "id": "run-...",
    "agentId": "agent-...",
    "status": "CREATING",
    "prompt": { "text": "Update the README with one short troubleshooting tip." },
    "createdAt": "2026-06-23T12:00:00.000Z",
    "updatedAt": "2026-06-23T12:00:00.000Z"
  }
}
```

`latestRun` is a mapped Run summary (`prompt` omitted). Only env var names are returned in `envVars`/`envVarNames`; values are encrypted at rest and never returned. GitHub auth may come from server `PI_CLOUD_GITHUB_TOKEN` or Agent `envVars`; provider/model API keys may also be required.

## Stream Run progress

```bash
export AGENT_ID=agent-...
export RUN_ID=run-...

curl -N "$PI_CLOUD_URL/v1/agents/$AGENT_ID/runs/$RUN_ID/stream" \
  -H "Authorization: Bearer $PI_CLOUD_API_TOKEN"
```

Events are Server-Sent Events. Persisted events have IDs formatted as `<runId>:<sequence>` and can be replayed; live heartbeat events may be emitted without an `id` and are not persisted or replayed. Public event names are `status`, `assistant`, `tool_call`, `result`, `error`, `done`, optional `thinking`, and live-only `heartbeat`.

```txt
id: run-...:1
event: status
data: {"status":"RUNNING","phase":"worker_startup"}

id: run-...:12
event: result
data: {"status":"FINISHED","branchName":"pi/docs-example-001","noChanges":false,"commitSha":"...","pushed":true}

id: run-...:13
event: done
data: {"status":"FINISHED"}
```

Resume from the next event after a disconnect:

```bash
curl -N "$PI_CLOUD_URL/v1/agents/$AGENT_ID/runs/$RUN_ID/stream" \
  -H "Authorization: Bearer $PI_CLOUD_API_TOKEN" \
  -H "Last-Event-ID: $RUN_ID:12"
```

## Get Run result

```bash
curl -sS "$PI_CLOUD_URL/v1/agents/$AGENT_ID/runs/$RUN_ID" \
  -H "Authorization: Bearer $PI_CLOUD_API_TOKEN"
```

Terminal success with a commit includes:

```json
{
  "run": {
    "id": "run-...",
    "status": "FINISHED",
    "result": {
      "status": "FINISHED",
      "branchName": "pi/docs-example-001",
      "noChanges": false,
      "commitSha": "...",
      "pushed": true
    },
    "finalAssistantText": "..."
  }
}
```

A successful no-change Run includes branch metadata and omits `commitSha`:

```json
{
  "status": "FINISHED",
  "branchName": "pi/docs-example-001",
  "noChanges": true,
  "pushed": false,
  "headCommit": "...",
  "baseCommit": "..."
}
```

Smoke-covered terminal error results include:

```json
{ "status": "ERROR", "statusReason": "setup_failed", "error": { "code": "setup_failed", "phase": "setup", "retryable": false } }
```

```json
{ "status": "ERROR", "statusReason": "git_push_failed", "error": { "code": "git_push_failed", "phase": "git_finalization", "retryable": true } }
```

```json
{ "status": "ERROR", "statusReason": "git_branch_conflict", "error": { "code": "git_branch_conflict", "phase": "branch_preparation", "retryable": false } }
```

```json
{ "status": "ERROR", "statusReason": "run_timeout", "error": { "code": "run_timeout", "phase": "agent", "retryable": true } }
```

```json
{ "status": "ERROR", "statusReason": "control_plane_restarted", "error": { "code": "control_plane_restarted", "phase": "control_plane", "retryable": true } }
```

Timeout errors may include captured Git metadata (`commitSha`, `pushed`, `baseCommit`) if timeout occurs during finalization.

## Create a follow-up Run

Follow-up Runs accept only a prompt; model, branch, env vars, and runtime config are immutable for the Agent.

```bash
curl -sS -X POST "$PI_CLOUD_URL/v1/agents/$AGENT_ID/runs" \
  -H "Authorization: Bearer $PI_CLOUD_API_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"prompt":{"text":"Now add a small unit test for that README helper."}}'
```

If another Run is active, the API returns `409` with `code: "agent_busy"`.

## Cancel a Run

Cancellation is accepted before Git finalization starts:

```bash
curl -sS -X POST "$PI_CLOUD_URL/v1/agents/$AGENT_ID/runs/$RUN_ID/cancel" \
  -H "Authorization: Bearer $PI_CLOUD_API_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"reason":"user requested"}'
```

A cancelled Run becomes:

```json
{
  "run": {
    "id": "run-...",
    "status": "CANCELLED",
    "statusReason": "user_cancelled",
    "result": { "status": "CANCELLED", "statusReason": "user_cancelled" }
  }
}
```

After Git finalization starts, cancellation returns `409` with `code: "run_not_cancellable"`.

## Delete an Agent

```bash
curl -sS -X DELETE "$PI_CLOUD_URL/v1/agents/$AGENT_ID" \
  -H "Authorization: Bearer $PI_CLOUD_API_TOKEN" \
  -i
```

A successful delete returns `204 No Content`.

Hard delete stops active work best-effort and removes DB rows, Agent data dirs, encrypted env material, and local worker metadata/containers best-effort. It never deletes remote branches or commits.
