import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { loadConfig } from '../../src/config/index.js';
import { createLogger } from '../../src/logging/index.js';
import { createStubRunOrchestrator } from '../../src/orchestration/index.js';
import { agentDataDirectory } from '../../src/persistence/index.js';
import { startServer, type RunningServer } from '../../src/server.js';

const API_TOKEN = 'dev-api-token-123';
const ENCRYPTION_KEY = 'x'.repeat(32);

function envForDataDir(dataDir: string, overrides: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    PI_CLOUD_API_TOKEN: API_TOKEN,
    PI_CLOUD_ENCRYPTION_KEY: ENCRYPTION_KEY,
    PI_CLOUD_DATA_DIR: dataDir,
    PI_CLOUD_HOST: '127.0.0.1',
    PI_CLOUD_PORT: '0',
    PI_CLOUD_LOG_LEVEL: 'silent',
    ...overrides,
  };
}

describe('authenticated MVP API', () => {
  it('/healthz is public and /v1/agents requires bearer auth', async () => {
    await withServer({}, async ({ server }) => {
      expect((await fetch(`${server.url}/healthz`)).status).toBe(200);

      const unauthenticated = await fetch(`${server.url}/v1/agents`);
      expect(unauthenticated.status).toBe(401);
      expect(await unauthenticated.json()).toEqual({
        error: { code: 'unauthorized', message: 'Missing or invalid bearer token', retryable: false },
      });
    });
  });

  it('creates an Agent with an explicit model, encrypted env vars, and an initial stub Run', async () => {
    await withServer({}, async ({ server }) => {
      const { response, body } = await postJson(server, '/v1/agents', {
        prompt: { text: 'Implement the thing' },
        repo: { url: 'https://github.com/example/repo' },
        model: 'pi-model-explicit',
        envVars: { GITHUB_TOKEN: 'super-secret-token' },
      });

      expect(response.status).toBe(201);
      expect(JSON.stringify(body)).not.toContain('super-secret-token');

      const agent = asRecord(body.agent);
      const run = asRecord(body.run);
      expect(agent.id).toEqual(expect.stringMatching(/^agent-/));
      expect(agent.model).toBe('pi-model-explicit');
      expect(agent.envVars).toEqual(['GITHUB_TOKEN']);
      expect(run.id).toEqual(expect.stringMatching(/^run-/));
      expect(['CREATING', 'RUNNING']).toContain(run.status);

      const terminalRun = await waitForRun(server, String(agent.id), String(run.id));
      expect(terminalRun.status).toBe('FINISHED');
      expect(terminalRun.result).toMatchObject({ noChanges: true });
    });
  });

  it('uses and freezes the configured default model when create Agent omits model', async () => {
    await withServer({ PI_CLOUD_DEFAULT_MODEL: 'pi-default-model' }, async ({ server }) => {
      const { response, body } = await postJson(server, '/v1/agents', {
        prompt: { text: 'Use the default model' },
        repo: { url: 'https://github.com/example/repo' },
      });

      expect(response.status).toBe(201);
      const agent = asRecord(body.agent);
      expect(agent.model).toBe('pi-default-model');

      const getResponse = await fetchJson(server, `/v1/agents/${String(agent.id)}`);
      expect(getResponse.response.status).toBe(200);
      expect(asRecord(getResponse.body.agent).model).toBe('pi-default-model');
    });
  });

  it('rejects create Agent without a model when no global default exists', async () => {
    await withServer({}, async ({ server }) => {
      const { response, body } = await postJson(server, '/v1/agents', {
        prompt: { text: 'Missing model' },
        repo: { url: 'https://github.com/example/repo' },
      });

      expect(response.status).toBe(400);
      expect(asRecord(body.error).code).toBe('model_required');
    });
  });

  it('rejects non-GitHub, non-HTTPS, and userinfo repo URLs', async () => {
    await withServer({}, async ({ server }) => {
      const invalidUrls = ['http://github.com/example/repo', 'https://gitlab.com/example/repo', 'https://token@github.com/example/repo'];

      for (const url of invalidUrls) {
        const { response, body } = await postJson(server, '/v1/agents', {
          prompt: { text: 'Invalid repo' },
          repo: { url },
          model: 'pi-model',
        });

        expect(response.status).toBe(400);
        expect(asRecord(body.error).code).toBe('invalid_repo_url');
      }
    });
  });

  it('stores explicit branch names and starting refs exactly as provided', async () => {
    await withServer({}, async ({ server }) => {
      const { response, body } = await postJson(server, '/v1/agents', {
        prompt: { text: 'Use explicit branch' },
        repo: { url: 'https://github.com/example/repo', startingRef: 'release/candidate' },
        model: 'pi-model',
        branchName: 'user/exact-branch-name',
      });

      expect(response.status).toBe(201);
      const agent = asRecord(body.agent);
      expect(asRecord(agent.repo).startingRef).toBe('release/candidate');
      expect(asRecord(agent.branch)).toMatchObject({ name: 'user/exact-branch-name', isExplicit: true });
    });
  });

  it('rejects follow-up Run attempts that try to override Agent configuration', async () => {
    await withServer({}, async ({ server }) => {
      const created = await createAgent(server, 'Original prompt');

      for (const override of [{ model: 'other-model' }, { branchName: 'other-branch' }, { envVars: { EXTRA: 'value' } }]) {
        const { response, body } = await postJson(server, `/v1/agents/${created.agentId}/runs`, {
          prompt: { text: 'Follow up' },
          ...override,
        });

        expect(response.status).toBe(400);
        expect(asRecord(body.error).code).toBe('unsupported_field');
      }
    });
  });

  it('returns 409 agent_busy while a stub Run is active', async () => {
    await withServer({}, async ({ server }) => {
      const created = await createAgent(server, 'Start work');
      const { response, body } = await postJson(server, `/v1/agents/${created.agentId}/runs`, {
        prompt: { text: 'Too soon' },
      });

      expect(response.status).toBe(409);
      expect(asRecord(body.error)).toMatchObject({ code: 'agent_busy', retryable: true });
    });
  });

  it('returns newest-first Agent and Run lists', async () => {
    await withServer({}, async ({ server }) => {
      const first = await createAgent(server, 'First Agent');
      await waitForRun(server, first.agentId, first.runId);
      const second = await createAgent(server, 'Second Agent');

      const agentsResponse = await fetchJson(server, '/v1/agents');
      expect(agentsResponse.response.status).toBe(200);
      const agents = asArray(agentsResponse.body.agents).map(asRecord);
      expect(agents.map((agent) => agent.id).slice(0, 2)).toEqual([second.agentId, first.agentId]);

      await waitForRun(server, second.agentId, second.runId);
      const followUp = await postJson(server, `/v1/agents/${first.agentId}/runs`, { prompt: { text: 'Follow-up' } });
      expect(followUp.response.status).toBe(201);
      const followUpRun = asRecord(followUp.body.run);

      const runsResponse = await fetchJson(server, `/v1/agents/${first.agentId}/runs`);
      expect(runsResponse.response.status).toBe(200);
      const runs = asArray(runsResponse.body.runs).map(asRecord);
      expect(runs.map((run) => run.id).slice(0, 2)).toEqual([followUpRun.id, first.runId]);
      expect(runs[0]).not.toHaveProperty('prompt');
    });
  });

  it('deletes Agent DB records and data directories best-effort', async () => {
    await withServer({}, async ({ server, dataDir }) => {
      const created = await createAgent(server, 'Delete me');
      const dataPath = agentDataDirectory(dataDir, created.agentId);
      expect((await fs.stat(dataPath)).isDirectory()).toBe(true);

      const deleteResponse = await fetch(`${server.url}/v1/agents/${created.agentId}`, {
        method: 'DELETE',
        headers: authHeaders(),
      });
      expect(deleteResponse.status).toBe(204);

      const getResponse = await fetchJson(server, `/v1/agents/${created.agentId}`);
      expect(getResponse.response.status).toBe(404);
      await expect(fs.stat(dataPath)).rejects.toThrow();
    });
  });

  it('streams persisted stub events, supports Last-Event-ID replay, and closes after done', async () => {
    await withServer({}, async ({ server }) => {
      const created = await createAgent(server, 'Stream me');
      await waitForRun(server, created.agentId, created.runId);

      const response = await fetch(`${server.url}/v1/agents/${created.agentId}/runs/${created.runId}/stream`, {
        headers: authHeaders(),
      });
      expect(response.status).toBe(200);
      const text = await response.text();
      expect(text).toContain(`id: ${created.runId}:1`);
      expect(text).toContain('event: status');
      expect(text).toContain('event: result');
      expect(text).toContain('event: done');

      const resumed = await fetch(`${server.url}/v1/agents/${created.agentId}/runs/${created.runId}/stream`, {
        headers: { ...authHeaders(), 'last-event-id': `${created.runId}:1` },
      });
      expect(resumed.status).toBe(200);
      expect(await resumed.text()).not.toContain(`id: ${created.runId}:1`);

      const invalid = await fetch(`${server.url}/v1/agents/${created.agentId}/runs/${created.runId}/stream`, {
        headers: { ...authHeaders(), 'last-event-id': 'run-other:1' },
      });
      expect(invalid.status).toBe(400);
      const invalidBody = asRecord(await invalid.json());
      expect(asRecord(invalidBody.error).code).toBe('invalid_last_event_id');
    });
  });

  it('cancels an active stub Run', async () => {
    await withServer({}, async ({ server }) => {
      const created = await createAgent(server, 'Cancel me');
      const { response, body } = await postJson(server, `/v1/agents/${created.agentId}/runs/${created.runId}/cancel`, {});

      expect(response.status).toBe(200);
      expect(asRecord(body.run).status).toBe('CANCELLED');
    });
  });
});

async function withServer(
  envOverrides: Record<string, string | undefined>,
  fn: (context: { readonly dataDir: string; readonly server: RunningServer }) => Promise<void>,
): Promise<void> {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-cloud-api-'));
  const config = loadConfig(envForDataDir(dataDir, envOverrides));
  const logger = createLogger({ level: 'silent' });
  const server = await startServer(config, logger, {
    reconcileWorkers: false,
    createOrchestrator: ({ persistence }) => createStubRunOrchestrator({ repositories: persistence.repositories, logger }),
  });

  try {
    await fn({ dataDir, server });
  } finally {
    await server.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
}

async function createAgent(server: RunningServer, promptText: string): Promise<{ readonly agentId: string; readonly runId: string }> {
  const { response, body } = await postJson(server, '/v1/agents', {
    prompt: { text: promptText },
    repo: { url: 'https://github.com/example/repo' },
    model: 'pi-model',
  });

  expect(response.status).toBe(201);
  const agent = asRecord(body.agent);
  const run = asRecord(body.run);
  return { agentId: String(agent.id), runId: String(run.id) };
}

async function waitForRun(server: RunningServer, agentId: string, runId: string): Promise<Record<string, unknown>> {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const { response, body } = await fetchJson(server, `/v1/agents/${agentId}/runs/${runId}`);
    expect(response.status).toBe(200);
    const run = asRecord(body.run);
    if (run.status === 'FINISHED' || run.status === 'ERROR' || run.status === 'CANCELLED') {
      return run;
    }

    await delay(25);
  }

  throw new Error(`Run did not reach a terminal status: ${runId}`);
}

async function postJson(
  server: RunningServer,
  route: string,
  body: unknown,
): Promise<{ readonly response: Response; readonly body: Record<string, unknown> }> {
  return fetchJson(server, route, {
    method: 'POST',
    headers: { ...authHeaders(), 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function fetchJson(
  server: RunningServer,
  route: string,
  init: RequestInit = {},
): Promise<{ readonly response: Response; readonly body: Record<string, unknown> }> {
  const response = await fetch(`${server.url}${route}`, {
    ...init,
    headers: { ...authHeaders(), ...init.headers },
  });
  const body = (await response.json()) as Record<string, unknown>;
  return { response, body };
}

function authHeaders(): Record<string, string> {
  return { authorization: `Bearer ${API_TOKEN}` };
}

function asRecord(value: unknown): Record<string, unknown> {
  expect(value).toBeTypeOf('object');
  expect(value).not.toBeNull();
  expect(Array.isArray(value)).toBe(false);
  return value as Record<string, unknown>;
}

function asArray(value: unknown): unknown[] {
  expect(Array.isArray(value)).toBe(true);
  return value as unknown[];
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
