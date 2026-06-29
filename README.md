# Pi Cloud Control Plane

Self-hosted API control plane for durable Pi coding-agent sessions in isolated Docker workers.

## Local development

Requires Node.js 24+ and pnpm.

```bash
pnpm install
pnpm check
```

`pnpm check` runs typecheck, lint, and the default unit/integration suite. Docker and live E2E tests are opt-in.

Start the API and frontend dev servers together. `pnpm dev` loads `.env` automatically when it exists; shell-exported variables take precedence.

```bash
cp .env.example .env
# edit .env, especially PI_CLOUD_DATA_DIR to an absolute user-writable path, then:
pnpm dev
```

Frontend-specific commands:

```bash
pnpm dev:web          # Vite frontend dev server
pnpm dev:api          # API server only
pnpm gen:api          # regenerate frontend OpenAPI types
pnpm build:client     # build frontend assets into dist/public
pnpm build:server     # build the backend into dist/
pnpm build            # build backend and frontend
```

The frontend uses same-origin API calls. In development, Vite proxies `/healthz` and `/v1/*` to the API server. The `/connect` page checks unauthenticated health, then validates the entered API token with `GET /v1/agents`.

Browser token storage is MVP-only self-hosted auth: tokens are stored in `sessionStorage` by default, or in `localStorage` when “remember this device” is selected. The “forget token” action clears both storage locations. Do not use this browser-token pattern as production-grade auth for a multi-user hosted service.

You can also point at a different env file:

```bash
PI_CLOUD_ENV_FILE=.env.local pnpm dev
```

Health check:

```bash
curl http://127.0.0.1:3000/healthz
```

Build images:

```bash
pnpm build:images
```

The control-plane Docker image is built with pnpm from `pnpm-lock.yaml`. It runs `pnpm build`, so the runtime image contains both the compiled backend in `dist/` and the frontend SPA assets in `dist/public`. In production (`NODE_ENV=production`), Express serves `/healthz` and `/v1/*` as API routes and serves frontend assets/routes such as `/agents` from the same origin.

For production, prefer this same-origin deployment (API and frontend on one host) to avoid exposing browser CORS credentials. If you deploy the frontend on a separate origin, put a proxy in front of the API or add explicit CORS handling for `/healthz`, `/v1/*`, and authenticated streaming endpoints.

## Docker Compose

```bash
cp .env.example .env
# edit .env with strong PI_CLOUD_API_TOKEN and PI_CLOUD_ENCRYPTION_KEY

docker compose --profile build-worker build
docker compose up -d pi-cloud
```

Compose mounts the host Docker socket and `${PI_CLOUD_HOST_DATA_DIR}` to `${PI_CLOUD_DATA_DIR}` so workers can be managed by the control plane and Pi sessions/control files survive worker cleanup. In local `.env`, keep both paths equal to the same absolute host path.

## API quick start

Create an Agent and initial Run:

```bash
curl -X POST http://127.0.0.1:3000/v1/agents \
  -H "Authorization: Bearer $PI_CLOUD_API_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"repo":{"url":"https://github.com/OWNER/REPO"},"prompt":{"text":"make the change"},"model":"provider/model-id","envVars":{"GITHUB_TOKEN":"'"$GITHUB_TOKEN"'"}}'
```

Stream progress:

```bash
curl -N http://127.0.0.1:3000/v1/agents/$AGENT_ID/runs/$RUN_ID/stream \
  -H "Authorization: Bearer $PI_CLOUD_API_TOKEN"
```

See `docs/llm-authored-docs/API_EXAMPLES.md` for create, stream, follow-up, cancel, and delete examples.

## Documentation

- `docs/llm-authored-docs/DEPLOYMENT.md` — production image and Compose deployment path.
- `docs/llm-authored-docs/API_EXAMPLES.md` — request/response examples for the MVP API.
- `docs/llm-authored-docs/OPERATIONS_RUNBOOK.md` — backup/restore, worker cleanup, common errors, and secret rotation.
- `docs/llm-authored-docs/E2E_TEST_HARNESS.md` — live GitHub/Docker/Pi E2E harness setup.
- `docs/llm-authored-docs/MVP_SCOPE_AUDIT.md` — final in-scope/out-of-scope audit.
- `docs/human-authored-docs/PI_CLOUD_MVP_ONE_PAGER.md` and `docs/human-authored-docs/TECHNICAL_ARCHITECTURE.md` — product and architecture source of truth.

## Test suites

```bash
pnpm test:unit
pnpm test:integration
```

Docker integration tests require Docker. By default they build/use `pi-cloud-worker:latest` unless `PI_CLOUD_WORKER_TEST_IMAGE` or `PI_CLOUD_BUILD_WORKER_TEST_IMAGE=0` is set:

```bash
PI_CLOUD_RUN_DOCKER_TESTS=1 pnpm test:integration
```

Live E2E tests require a running deployment, writable GitHub fixture repository, and provider credentials for the selected model. `pnpm test:e2e` loads `.env.e2e` automatically when it exists:

```bash
cp .env.e2e.example .env.e2e
# edit .env.e2e, including PI_CLOUD_E2E_AGENT_ENV_JSON for model provider keys
pnpm test:e2e
```

## Core configuration

Required:

- `PI_CLOUD_API_TOKEN` (at least 8 characters)
- `PI_CLOUD_ENCRYPTION_KEY` (at least 32 characters)

Selected optional settings/defaults:

- `PI_CLOUD_HOST=0.0.0.0`
- `PI_CLOUD_PORT=3000`
- `PI_CLOUD_DATA_DIR=/var/lib/pi-cloud`
- `PI_CLOUD_DEFAULT_MODEL`
- `PI_CLOUD_GITHUB_TOKEN`
- `PI_CLOUD_LOG_LEVEL=info`
- `PI_CLOUD_CONTAINER_IDLE_TTL_SECONDS=14400`
- `PI_CLOUD_RUN_TIMEOUT_SECONDS=7200`
- `PI_CLOUD_WORKER_IMAGE=pi-cloud-worker:latest`
- `PI_CLOUD_DEFAULT_WORKER_CPUS=2`
- `PI_CLOUD_DEFAULT_WORKER_MEMORY_BYTES=4294967296`
- `PI_CLOUD_DEFAULT_WORKER_PIDS=1024`
- `PI_CLOUD_MAX_WORKER_CPUS` / `PI_CLOUD_MAX_WORKER_MEMORY_BYTES` / `PI_CLOUD_MAX_WORKER_PIDS`
- `PI_CLOUD_ENABLE_THINKING_EVENTS=false`
- `PI_CLOUD_DEBUG_RAW_PI_EVENTS=false`
- `PI_CLOUD_RAW_PI_EVENT_MAX_BYTES=262144`
- `PI_CLOUD_GIT_AUTHOR_NAME=pi-cloud[bot]`
- `PI_CLOUD_GIT_AUTHOR_EMAIL=pi-cloud@users.noreply.github.com`
