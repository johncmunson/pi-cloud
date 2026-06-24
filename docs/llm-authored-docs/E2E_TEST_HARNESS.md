# MVP Live E2E Smoke Harness

The E2E smoke suite is opt-in because it uses a real Pi Cloud deployment, Docker workers, Pi RPC, and a GitHub fixture repository that the test token may modify.

Default `npm test` skips the suite. `npm run test:e2e` / `pnpm test:e2e` loads `.env.e2e` into the test process automatically when it exists. Docker Compose still reads `.env`; it does not read `.env.e2e` unless you explicitly source/export those values before running Compose. The usual flow is:

```bash
cp .env.e2e.example .env.e2e
# edit .env.e2e, then:
pnpm test:e2e
```

## Fixture repository requirements

Use a disposable GitHub HTTPS repository, for example `https://github.com/OWNER/pi-cloud-fixture`.

The fixture should:

- be safe for automated branches under `pi/e2e-*`,
- have a normal starting branch such as `main`,
- allow the configured GitHub token to create/delete branches and push commits,
- contain enough minimal project files for Pi to edit simple text files,
- not require Docker-in-Docker or host secrets.

The test harness creates unique branch names and deletes them after each test by default. If cleanup fails, remove branches manually:

```bash
git push https://github.com/OWNER/pi-cloud-fixture :refs/heads/pi/e2e-...
```

## Running against local Compose

```bash
cp .env.example .env
# edit .env: PI_CLOUD_API_TOKEN, PI_CLOUD_ENCRYPTION_KEY, PI_CLOUD_DEFAULT_MODEL or per-test model
# for local Compose smoke/restart/startup runs, keep PI_CLOUD_DATA_DIR and
# PI_CLOUD_HOST_DATA_DIR equal to the same absolute host path

docker compose --profile build-worker build
docker compose up -d pi-cloud

cp .env.e2e.example .env.e2e
# edit .env.e2e: fixture repo, API token, write/read-only GitHub tokens, model, and provider keys in PI_CLOUD_E2E_AGENT_ENV_JSON

pnpm test:e2e
```

If your deployment has `PI_CLOUD_DEFAULT_MODEL`, `PI_CLOUD_E2E_MODEL` may be omitted. Model provider credentials needed by Pi should be placed in `PI_CLOUD_E2E_AGENT_ENV_JSON` so they are sent as Agent-scoped env vars.

For local Compose, especially when using smoke commands that restart or start the control plane, set `PI_CLOUD_DATA_DIR` and `PI_CLOUD_HOST_DATA_DIR` to the same absolute host path. This keeps container and host path resolution aligned across worker volume mounts and restart/startup commands.

## Environment variables

| Variable | Required | Description |
| --- | --- | --- |
| `PI_CLOUD_RUN_E2E_TESTS=1` | yes | Enables the skipped E2E suite. |
| `PI_CLOUD_E2E_BASE_URL` | no | Pi Cloud URL, default `http://127.0.0.1:3000`. |
| `PI_CLOUD_E2E_API_TOKEN` | yes | Bearer token for the target deployment. |
| `PI_CLOUD_E2E_REPO_URL` | yes | GitHub HTTPS fixture repository URL. |
| `PI_CLOUD_E2E_MODEL` | no | Model to pass on Agent creation when the server has no default model. |
| `PI_CLOUD_E2E_STARTING_REF` | no | Starting ref used by the harness, default `main`. The suite does not test server-side default resolution when `startingRef` is omitted. |
| `PI_CLOUD_E2E_GITHUB_TOKEN` | recommended | Token passed as Agent `GITHUB_TOKEN` and used by the harness for remote branch verification/cleanup. For normal tests, this takes precedence over `PI_CLOUD_E2E_AGENT_ENV_JSON.GITHUB_TOKEN`; if omitted, the JSON value is used when present. |
| `PI_CLOUD_E2E_GITHUB_RO_TOKEN` | optional | Read-only token used for the negative push-failure test. It must be able to clone the fixture repo but must not be able to push branches. If omitted, that test is skipped. When configured, it overrides `GITHUB_TOKEN` for the push-failure test only. |
| `PI_CLOUD_E2E_AGENT_ENV_JSON` | recommended | JSON object of additional Agent env vars, for example `{\"OPENAI_API_KEY\":\"...\",\"ANTHROPIC_API_KEY\":\"...\"}`. Values must be strings. |
| `PI_CLOUD_E2E_BRANCH_PREFIX` | no | Branch prefix, default `pi/e2e`. |
| `PI_CLOUD_E2E_TIMEOUT_MS` | no | Per-test wait budget, default `600000`. |
| `PI_CLOUD_E2E_CLEANUP_REMOTE_BRANCHES=0` | no | Retain test branches for manual inspection. |
| `PI_CLOUD_E2E_RESTART_COMMAND` | optional | Shell command used by the optional restart test to restart the control plane. |
| `PI_CLOUD_DATA_DIR` | local Compose | Data directory seen by the service container. For local Compose smoke/restart/startup commands, keep equal to `PI_CLOUD_HOST_DATA_DIR` and use the same absolute host path. |
| `PI_CLOUD_HOST_DATA_DIR` | local Compose | Host data directory used for worker volume mounts. For local Compose smoke/restart/startup commands, keep equal to `PI_CLOUD_DATA_DIR` and use the same absolute host path. |

## Covered scenarios

`tests/e2e/mvp.e2e.test.ts` is a representative smoke suite covering:

- first Run happy path with live SSE terminal events/status/result/done, one reported commit SHA, branch name, and optional remote HEAD verification,
- first Run no-change success with branch name, `noChanges: true`, and no `commitSha`,
- cold follow-up after no-change with branch lineage preserved,
- setup command success and setup failure,
- push failure with `PI_CLOUD_E2E_GITHUB_RO_TOKEN` when configured; skipped when the read-only token is omitted,
- explicit branch conflict failure,
- pre-finalization cancellation,
- pre-finalization timeout as `ERROR(run_timeout)`,
- optional control-plane restart reconciliation when `PI_CLOUD_E2E_RESTART_COMMAND` is configured.

These scenarios exercise a representative API/control-plane/Docker/Pi/lifecycle/GitHub smoke path. They intentionally do not cover every MVP edge case, including hot follow-up reuse, active-run guard behavior, cancel-after-finalization, timeout-during-finalization, omitted `startingRef` default resolution, explicit base-commit assertions, session-resume assertions, PR creation, webhooks, UI, and branch deletion by the product. Branch cleanup is performed by the test harness only.
