import fs from 'node:fs/promises';

import { describe, expect, it } from 'vitest';

const OPTIONAL_COMPOSE_PASSTHROUGH_ENV = [
  'PI_CLOUD_DEFAULT_MODEL',
  'PI_CLOUD_GITHUB_TOKEN',
  'PI_CLOUD_ENABLE_THINKING_EVENTS',
  'PI_CLOUD_DEBUG_RAW_PI_EVENTS',
  'PI_CLOUD_RAW_PI_EVENT_MAX_BYTES',
  'PI_CLOUD_DEFAULT_WORKER_CPUS',
  'PI_CLOUD_DEFAULT_WORKER_MEMORY_BYTES',
  'PI_CLOUD_DEFAULT_WORKER_PIDS',
  'PI_CLOUD_MAX_WORKER_CPUS',
  'PI_CLOUD_MAX_WORKER_MEMORY_BYTES',
  'PI_CLOUD_MAX_WORKER_PIDS',
] as const;

function extractPiCloudServiceEnvironment(compose: string): string {
  const match = /^    environment:\n(?<environment>(?:      .+\n)+)    volumes:/m.exec(compose);

  expect(match?.groups?.environment).toBeDefined();
  return match?.groups?.environment ?? '';
}

function extractConfigPiCloudEnvNames(source: string): string[] {
  const names = Array.from(source.matchAll(/['"`](PI_CLOUD_[A-Z0-9_]+)['"`]/g), (match) => match[1]).filter(
    (name): name is string => name !== undefined,
  );

  return Array.from(new Set(names)).sort();
}

function extractComposeEnvironmentNames(environmentBlock: string): string[] {
  const names = Array.from(
    environmentBlock.matchAll(/^      - "?(PI_CLOUD_[A-Z0-9_]+)(?:=|"?$)/gm),
    (match) => match[1],
  ).filter((name): name is string => name !== undefined);

  return Array.from(new Set(names)).sort();
}

describe('release packaging files', () => {
  it('control-plane Dockerfile uses production defaults, one HTTP port, data volume, and healthcheck', async () => {
    const dockerfile = await fs.readFile('Dockerfile', 'utf8');

    expect(dockerfile).toContain('FROM node:24-bookworm-slim AS runtime');
    expect(dockerfile).toContain('NODE_ENV=production');
    expect(dockerfile).toContain('PI_CLOUD_DATA_DIR=/var/lib/pi-cloud');
    expect(dockerfile.match(/^EXPOSE\s+3000$/gm)).toHaveLength(1);
    expect(dockerfile).toContain('VOLUME ["/var/lib/pi-cloud"]');
    expect(dockerfile).toContain('HEALTHCHECK');
    expect(dockerfile).toContain('/healthz');
  });

  it('compose deployment requires secrets and mounts only the intended control-plane volumes', async () => {
    const compose = await fs.readFile('compose.yaml', 'utf8');

    expect(compose).toContain('"PI_CLOUD_API_TOKEN=${PI_CLOUD_API_TOKEN:?set PI_CLOUD_API_TOKEN}"');
    expect(compose).toContain('"PI_CLOUD_ENCRYPTION_KEY=${PI_CLOUD_ENCRYPTION_KEY:?set PI_CLOUD_ENCRYPTION_KEY}"');
    expect(compose).toContain('"PI_CLOUD_DATA_DIR=${PI_CLOUD_DATA_DIR:-/var/lib/pi-cloud}"');
    expect(compose).toContain('${PI_CLOUD_HOST_DATA_DIR:-/var/lib/pi-cloud}:${PI_CLOUD_DATA_DIR:-/var/lib/pi-cloud}');
    expect(compose).toContain('/var/run/docker.sock:/var/run/docker.sock');
    expect(compose).toContain('"${PI_CLOUD_HTTP_PORT:-3000}:3000"');
    expect(compose).toContain('profiles:');
    expect(compose).toContain('build-worker');
  });

  it('compose forwards every PI_CLOUD app config variable without empty-string optional defaults', async () => {
    const [compose, configSource] = await Promise.all([
      fs.readFile('compose.yaml', 'utf8'),
      fs.readFile('src/config/index.ts', 'utf8'),
    ]);
    const environmentBlock = extractPiCloudServiceEnvironment(compose);
    const configEnvNames = extractConfigPiCloudEnvNames(configSource);
    const composeEnvNames = extractComposeEnvironmentNames(environmentBlock);

    expect(composeEnvNames).toEqual(expect.arrayContaining(configEnvNames));

    for (const name of OPTIONAL_COMPOSE_PASSTHROUGH_ENV) {
      expect(environmentBlock).toMatch(new RegExp(`^      - "${name}"$`, 'm'));
      expect(environmentBlock).not.toContain(`\${${name}`);
    }
  });

  it('default worker image build preserves the MVP compatibility contract', async () => {
    const workerDockerfile = await fs.readFile('worker-image/Dockerfile', 'utf8');

    expect(workerDockerfile).toContain('ARG PI_VERSION=0.79.9');
    expect(workerDockerfile).toContain('io.pi-cloud.worker="true"');
    expect(workerDockerfile).toContain('io.pi-cloud.worker.protocol="1"');
    expect(workerDockerfile).toContain('apt-get install -y --no-install-recommends bash ca-certificates git ripgrep');
    expect(workerDockerfile).toContain('useradd --uid 10001 --gid 10001');
    expect(workerDockerfile).toContain('/home/pi-cloud/.pi/agent/extensions/pi-cloud-lifecycle/index.ts');
    expect(workerDockerfile).toContain('USER 10001:10001');
    expect(workerDockerfile).not.toContain('/var/run/docker.sock');
  });

  it('E2E example env documents the live smoke-test variables and Agent env passthrough', async () => {
    const example = await fs.readFile('.env.e2e.example', 'utf8');

    expect(example).toContain('PI_CLOUD_RUN_E2E_TESTS=1');
    expect(example).toContain('PI_CLOUD_E2E_REPO_URL=');
    expect(example).toContain('PI_CLOUD_E2E_GITHUB_TOKEN=');
    expect(example).toContain('PI_CLOUD_E2E_AGENT_ENV_JSON=');
  });

  it('release documentation covers deployment, API examples, operations, E2E, and scope audit', async () => {
    const docs = await Promise.all([
      fs.readFile('docs/llm-authored-docs/DEPLOYMENT.md', 'utf8'),
      fs.readFile('docs/llm-authored-docs/API_EXAMPLES.md', 'utf8'),
      fs.readFile('docs/llm-authored-docs/OPERATIONS_RUNBOOK.md', 'utf8'),
      fs.readFile('docs/llm-authored-docs/E2E_TEST_HARNESS.md', 'utf8'),
      fs.readFile('docs/llm-authored-docs/MVP_SCOPE_AUDIT.md', 'utf8'),
    ]);
    const joined = docs.join('\n');

    expect(joined).toContain('docker compose --profile build-worker build');
    expect(joined).toContain('POST "$PI_CLOUD_URL/v1/agents"');
    expect(joined).toContain('control_plane_restarted');
    expect(joined).toContain('PI_CLOUD_RUN_E2E_TESTS=1');
    expect(joined).toContain('PI_CLOUD_E2E_AGENT_ENV_JSON');
    expect(joined).toContain('web UI');
  });
});
