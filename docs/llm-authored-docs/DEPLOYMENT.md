# Pi Cloud MVP Deployment

This document is the repeatable packaging/deployment path for the MVP control plane and default worker image.

## Images

Build both images locally:

```bash
pnpm build:images
```

Equivalent explicit commands:

```bash
docker build -t pi-cloud:latest .
docker build -f worker-image/Dockerfile -t pi-cloud-worker:latest worker-image
```

The control-plane image:

- runs `node dist/index.js` with `NODE_ENV=production`,
- exposes only port `3000`,
- declares `/var/lib/pi-cloud` as its only volume,
- includes compiled backend files in `dist/` and frontend SPA assets in `dist/public`,
- serves `/healthz`, `/v1/*`, and frontend routes from one origin in production,
- includes a `/healthz` Docker healthcheck.

The worker image is reproducible from `worker-image/Dockerfile`, carries the compatibility labels `io.pi-cloud.worker=true` and `io.pi-cloud.worker.protocol=1`, runs as UID/GID `10001`, and bakes the lifecycle extension into `/home/pi-cloud/.pi/agent/extensions/pi-cloud-lifecycle/index.ts`.

## Docker Compose

1. Create an environment file:

   ```bash
   cp .env.example .env
   editor .env
   ```

   Required values:
   - `PI_CLOUD_API_TOKEN`: static bearer token for `/v1/*`; at least 8 characters.
   - `PI_CLOUD_ENCRYPTION_KEY`: at least 32 random characters; used to encrypt/decrypt Agent env vars.

2. Build images:

   ```bash
   docker compose --profile build-worker build
   ```

3. Start the control plane:

   ```bash
   docker compose up -d pi-cloud
   curl http://127.0.0.1:3000/healthz
   ```

`compose.yaml` mounts:

- `${PI_CLOUD_HOST_DATA_DIR:-/var/lib/pi-cloud}` to `${PI_CLOUD_DATA_DIR:-/var/lib/pi-cloud}`,
- `/var/run/docker.sock` so the control plane can create workers.

For local development, keep `PI_CLOUD_HOST_DATA_DIR` and `PI_CLOUD_DATA_DIR` set to the same absolute host path (as in `.env.example`) so worker bind mounts resolve both on the host Docker daemon and inside the control-plane container.

Mounting the Docker socket is root-equivalent. Run Pi Cloud only on trusted self-hosted infrastructure.

## Required runtime configuration

Minimum:

```txt
PI_CLOUD_API_TOKEN
PI_CLOUD_ENCRYPTION_KEY
```

Common optional values:

```txt
PI_CLOUD_DEFAULT_MODEL=provider/model-id
PI_CLOUD_GITHUB_TOKEN=github_pat_...
PI_CLOUD_DATA_DIR=/var/lib/pi-cloud
PI_CLOUD_LOG_LEVEL=info
PI_CLOUD_WORKER_IMAGE=pi-cloud-worker:latest
PI_CLOUD_CONTAINER_IDLE_TTL_SECONDS=14400
PI_CLOUD_RUN_TIMEOUT_SECONDS=7200
PI_CLOUD_GIT_AUTHOR_NAME=pi-cloud[bot]
PI_CLOUD_GIT_AUTHOR_EMAIL=pi-cloud@users.noreply.github.com
PI_CLOUD_ENABLE_THINKING_EVENTS=0
PI_CLOUD_DEBUG_RAW_PI_EVENTS=0
PI_CLOUD_RAW_PI_EVENT_MAX_BYTES=262144
PI_CLOUD_DEFAULT_WORKER_CPUS=2
PI_CLOUD_DEFAULT_WORKER_MEMORY_BYTES=4294967296
PI_CLOUD_DEFAULT_WORKER_PIDS=1024
PI_CLOUD_MAX_WORKER_CPUS=2
PI_CLOUD_MAX_WORKER_MEMORY_BYTES=4294967296
PI_CLOUD_MAX_WORKER_PIDS=1024
```

If `PI_CLOUD_DEFAULT_MODEL` is not set, every Agent creation request must include `model`.

GitHub auth can use a server-wide token passed to the control plane as `PI_CLOUD_GITHUB_TOKEN` or a per-Agent token passed as `envVars.GITHUB_TOKEN`; the per-Agent token takes precedence.

`compose.yaml` explicitly lists the supported Pi Cloud app configuration variables passed into the container. Optional pass-through values such as `PI_CLOUD_DEFAULT_MODEL`, `PI_CLOUD_GITHUB_TOKEN`, thinking/raw-event flags, and worker resource limits can be set in `.env`; when they are omitted, they remain unset in the container and the application defaults apply.

## Smoke-test the deployment

The live E2E smoke suite is opt-in and runs against a deployed control plane:

```bash
cp .env.e2e.example .env.e2e
editor .env.e2e
pnpm test:e2e
```

Set at least:

- `PI_CLOUD_RUN_E2E_TESTS=1`.
- `PI_CLOUD_E2E_API_TOKEN` to the same value as the deployment `PI_CLOUD_API_TOKEN`.
- `PI_CLOUD_E2E_REPO_URL` to a writable fixture repository URL.
- `PI_CLOUD_E2E_GITHUB_TOKEN` to a token with access to that fixture repository.
- `PI_CLOUD_E2E_AGENT_ENV_JSON` to provider credentials needed by the selected model.
- `PI_CLOUD_E2E_MODEL` if the deployment has no `PI_CLOUD_DEFAULT_MODEL`.

`.env.e2e` is consumed by the test runner, not by Docker Compose.
