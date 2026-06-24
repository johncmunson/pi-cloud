# Pi Cloud MVP Operations Runbook

Pi Cloud is single-tenant and self-hosted. Treat the host, Docker socket, data directory, configured tokens, and trusted repositories as privileged.

## Health and logs

```bash
curl http://127.0.0.1:3000/healthz
docker compose logs -f pi-cloud
```

Useful correlation fields in logs include request ID, Agent ID, Run ID, worker container ID, and phase.

## Live E2E smoke test

Run only against a trusted deployment and a disposable writable GitHub fixture repository. The suite creates and may leave remote `pi/e2e-*` branches.

```bash
docker compose --profile build-worker build
docker compose up -d pi-cloud
cp .env.e2e.example .env.e2e
```

Edit `.env.e2e` and set `PI_CLOUD_RUN_E2E_TESTS=1`, `PI_CLOUD_E2E_BASE_URL`, `PI_CLOUD_E2E_API_TOKEN`, `PI_CLOUD_E2E_REPO_URL`, `PI_CLOUD_E2E_MODEL` if needed, `PI_CLOUD_E2E_GITHUB_TOKEN` with write access, and provider credentials in `PI_CLOUD_E2E_AGENT_ENV_JSON`. Optionally set `PI_CLOUD_E2E_GITHUB_RO_TOKEN` for push-failure coverage and `PI_CLOUD_E2E_RESTART_COMMAND='docker compose restart pi-cloud'` for restart reconciliation coverage.

```bash
npm run test:e2e
```

If automatic cleanup is disabled or interrupted, manually delete leftover `pi/e2e-*` branches from the fixture repository.

## Data directory backup

Default host data directory: `/var/lib/pi-cloud`. The commands below assume that default; Compose users with `PI_CLOUD_HOST_DATA_DIR` set must substitute that host path.

Contents include:

- `pi-cloud.sqlite`, SQLite WAL/SHM files,
- `agents/<agent-id>/sessions`, persisted Pi session files,
- `agents/<agent-id>/control`, lifecycle request/result/event files.

Recommended consistent backup: first ensure no Runs are active. For the safest backup, stop the control plane and remove managed workers before archiving so SQLite and session/control files are captured together.

```bash
docker compose stop pi-cloud
docker ps -aq --filter label=pi-cloud.managed=true | xargs -r docker rm -f
sudo tar -C /var/lib -czf pi-cloud-backup-$(date +%Y%m%d%H%M%S).tar.gz pi-cloud
docker compose up -d pi-cloud
```

Hot backups are possible with SQLite backup tooling, but the MVP runbook recommends the stopped-service approach above.

## Restore

These restore commands also assume the default host data directory `/var/lib/pi-cloud`; Compose users with `PI_CLOUD_HOST_DATA_DIR` set must substitute that host path.

```bash
docker compose stop pi-cloud
docker ps -aq --filter label=pi-cloud.managed=true | xargs -r docker rm -f
sudo rm -rf /var/lib/pi-cloud
sudo tar -C /var/lib -xzf pi-cloud-backup-YYYYMMDDHHMMSS.tar.gz
docker compose up -d pi-cloud
```

After restore/startup, Pi Cloud marks any Runs that were active at shutdown as `ERROR(control_plane_restarted)` and removes labeled workers best-effort. Create follow-up Runs to continue from durable GitHub branch state and persisted Pi sessions.

## Worker cleanup

Pi Cloud labels managed workers with:

```txt
pi-cloud.managed=true
pi-cloud.agent-id=<agent-id>
```

List managed workers:

```bash
docker ps -a --filter label=pi-cloud.managed=true \
  --format 'table {{.ID}}\t{{.Status}}\t{{.Image}}\t{{.Label "pi-cloud.agent-id"}}'
```

Remove orphaned/stale managed workers safely when the control plane is stopped or after confirming no Runs are active:

```bash
docker ps -aq --filter label=pi-cloud.managed=true | xargs -r docker rm -f
```

Do not use broad `docker system prune` on shared hosts unless you have reviewed unrelated containers/images.

## Common terminal errors

| Code | Typical cause | Operator action |
| --- | --- | --- |
| `agent_busy` | A Run is already `CREATING` or `RUNNING` for the Agent. | Wait for the active Run, cancel it before finalization, or create another Agent for parallel work. |
| `run_not_cancellable` | Cancellation requested after Git finalization started or after terminal state. | Wait for final result; inspect commit/push metadata if timeout/failure occurs. |
| `run_timeout` | The single Run deadline elapsed. | `PI_CLOUD_RUN_TIMEOUT_SECONDS` is the global maximum; per-Agent `resourceLimits.runTimeoutSeconds` can lower it or set any value up to that max. Inspect whether `gitStateUncertain` is present for finalization timeouts. |
| `control_plane_restarted` | The service restarted while a Run was active. | Confirm worker cleanup, then create a follow-up Run. |
| `worker_image_unavailable` | Docker cannot find/pull the worker image. | Build/pull the image named by `PI_CLOUD_WORKER_IMAGE`. |
| `worker_image_incompatible` | Worker image is missing labels, tools, writable paths, or lifecycle extension. | Rebuild from `worker-image/Dockerfile` or derive custom images from it. |
| `worker_missing_lifecycle_extension` | Pi started but the lifecycle extension handshake did not appear or mismatched the boot ID. | Rebuild worker image; verify extension path and file permissions. |
| `git_clone_failed` / `git_starting_ref_not_found` | Repo URL/auth/ref problem during cold workspace prep. | Verify GitHub HTTPS URL, token access, and starting ref. |
| `git_default_branch_resolution_failed` | Default branch lookup failed when no starting ref was supplied. | Verify repo URL/auth and GitHub availability, or set an explicit starting ref. |
| `git_base_commit_resolution_failed` | Starting ref did not resolve to a base commit. | Verify the ref exists and token access permits fetch/ls-remote. |
| `git_branch_conflict` | Explicit `branchName` already exists. | Use a different explicit branch or omit `branchName` for generated names. |
| `git_branch_prepare_failed` | Worker could not prepare the target branch. | Inspect branch diagnostics and token/ref access; retry after cleaning conflicts. |
| `git_followup_state_missing` / `git_followup_checkout_failed` | Follow-up Run could not recover prior branch/session state. | Inspect prior Run branch metadata and worker control files; create a fresh Agent if needed. |
| `git_workspace_cleanup_failed` | Worker could not clean/reuse the workspace. | Remove the managed worker or Agent workspace after preserving needed state. |
| `setup_failed` / `setup_timeout` | Cold setup command failed or exceeded the Run deadline. | Inspect `run.error` and `agents/<agent-id>/control/runs/<run-id>/setup.json`; fix the command or timeout. |
| `user_cancelled` | Run was cancelled before finalization completed. | Confirm terminal state and branch metadata; create a follow-up Run if needed. |
| `worker_container_error` | Worker container exited unexpectedly or Docker reported an error. | Inspect worker logs/container status and host Docker health. |
| `git_commit_failed` / `git_push_failed` / `git_finalization_failed` | Finalization commit/push failed. | Verify Git author config, branch protection, token scopes, and remote access. |
| `rpc_process_start_failed` / `rpc_command_failed` | Pi RPC startup/command failed. | Check worker image Pi version, model config, repo trust, and worker logs. |

Public API errors are redacted. Raw Pi events are only persisted when `PI_CLOUD_DEBUG_RAW_PI_EVENTS=1` and are size-capped.

## Secret rotation

### API token

1. Update `PI_CLOUD_API_TOKEN` in `.env` or the deployment secret store.
2. Restart the control plane:
   ```bash
   docker compose up -d --force-recreate pi-cloud
   ```
3. Update clients to use the new bearer token.

### Server-wide GitHub token

1. Update `PI_CLOUD_GITHUB_TOKEN` if you use a server-wide token.
2. Restart the control plane:
   ```bash
   docker compose up -d --force-recreate pi-cloud
   ```
3. Startup reconciliation marks active Runs `ERROR(control_plane_restarted)` and removes labeled workers best-effort. If cleanup is skipped or fails, manually remove managed workers:
   ```bash
   docker ps -aq --filter label=pi-cloud.managed=true | xargs -r docker rm -f
   ```

Agent-scoped `envVars.GITHUB_TOKEN` is immutable in the MVP. To rotate it, create a new Agent or delete/recreate the Agent after preserving any needed remote branch/session context manually.

### Encryption key

`PI_CLOUD_ENCRYPTION_KEY` decrypts Agent env vars. Do not rotate it without first making a full backup.

MVP limitation: there is no built-in online re-encryption endpoint. Safe options are:

- recreate Agents with env vars under a new key, or
- run an offline maintenance script that starts with the old key, decrypts env vars, writes them with the new key, then restarts with the new key.

Keep the old key until you have verified all existing Agent env vars decrypt under the new key.

## Known limitations

- API-only MVP; no UI, webhooks, PR creation, artifacts, MCP, or per-run model overrides.
- Repositories and repo-local Pi resources are trusted; `--approve` is intentionally used for RPC mode.
- Docker socket access is root-equivalent.
- Timeout during Git finalization may expose commit/push metadata with `gitStateUncertain` if the worker must be killed before final state is known.
- Live smoke tests require a trusted deployment, disposable writable GitHub fixture repository, GitHub tokens, and provider credentials for the selected model.
