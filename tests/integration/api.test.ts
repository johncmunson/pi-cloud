import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { loadConfig } from '../../src/config/index.js';
import { createLogger } from '../../src/logging/index.js';
import { createStubRunOrchestrator, type RunOrchestrator } from '../../src/orchestration/index.js';
import { agentDataDirectory } from '../../src/persistence/index.js';
import { startServer, type RunningServer, type StartServerOptions } from '../../src/server.js';
import type { DockerWorkerManager } from '../../src/workers/index.js';

const API_TOKEN = 'dev-api-token-123';
const ENCRYPTION_KEY = 'x'.repeat(32);

interface SseEvent {
  readonly id?: string;
  readonly event: string;
  readonly data: unknown;
}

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
      expect(unauthenticated.headers.get('www-authenticate')).toBe('Bearer');
      expect(await unauthenticated.json()).toEqual({ code: 'unauthorized', message: 'Missing or invalid bearer token', retryable: false });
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
      assertAgentSchemaShape(agent);
      assertRunSchemaShape(run, 'full');
      expect(agent.id).toEqual(expect.stringMatching(/^agent-/));
      expect(agent.model).toBe('pi-model-explicit');
      expect(agent.envVarNames).toEqual(['GITHUB_TOKEN']);
      expect(agent).not.toHaveProperty('envVars');
      expect(agent).not.toHaveProperty('setupCommand');
      expect(agent).not.toHaveProperty('workerImage');
      expect(agent).not.toHaveProperty('resourceLimits');
      expect(agent).not.toHaveProperty('activeSessionPath');
      expect(asRecord(agent.worker)).toMatchObject({ state: 'none', containerId: null, image: null });
      expect(asRecord(agent.worker)).not.toHaveProperty('hot');
      expect(asRecord(agent.worker)).not.toHaveProperty('dockerContainerId');
      assertRunSchemaShape(asRecord(agent.latestRun), 'summary');
      expect(asRecord(agent.latestRun)).toMatchObject({ id: run.id, agentId: agent.id });
      expect(run.id).toEqual(expect.stringMatching(/^run-/));
      expect(['CREATING', 'RUNNING']).toContain(run.status);

      const terminalRun = await waitForRun(server, String(agent.id), String(run.id));
      assertRunSchemaShape(terminalRun, 'full');
      expect(terminalRun.status).toBe('FINISHED');
      expect(terminalRun.prompt).toEqual({ text: 'Implement the thing' });
      expect(terminalRun).not.toHaveProperty('finalAssistantText');
      expect(terminalRun.result).toMatchObject({ status: 'FINISHED', noChanges: true, finalAssistantText: expect.any(String) });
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
      const getAgent = asRecord(getResponse.body);
      assertAgentSchemaShape(getAgent);
      expect(getAgent.model).toBe('pi-default-model');
    });
  });

  it('accepts documented memoryMiB resource limits without exposing internal memoryBytes', async () => {
    await withServer({}, async ({ server }) => {
      const { response, body } = await postJson(server, '/v1/agents', {
        prompt: { text: 'Use documented memory limit' },
        repo: { url: 'https://github.com/example/repo' },
        model: 'pi-model',
        resourceLimits: { memoryMiB: 512 },
      });

      expect(response.status).toBe(201);
      expect(JSON.stringify(body)).not.toContain('memoryBytes');

      const agent = asRecord(body.agent);
      expect(asRecord(asRecord(agent.runtime).resourceLimits).memoryMiB).toBe(512);

      const getResponse = await fetchJson(server, `/v1/agents/${String(agent.id)}`);
      expect(getResponse.response.status).toBe(200);
      expect(JSON.stringify(getResponse.body)).not.toContain('memoryBytes');
      expect(asRecord(asRecord(asRecord(getResponse.body).runtime).resourceLimits).memoryMiB).toBe(512);

      const listResponse = await fetchJson(server, '/v1/agents');
      expect(listResponse.response.status).toBe(200);
      expect(JSON.stringify(listResponse.body)).not.toContain('memoryBytes');
      expect(asRecord(asRecord(asRecord(asArray(listResponse.body)[0]).runtime).resourceLimits).memoryMiB).toBe(512);
    });
  });

  it('rejects invalid or internal memory resource limit request fields', async () => {
    await withServer({}, async ({ server }) => {
      for (const memoryMiB of [0, -1, 1.5, '512', null, Number.MAX_SAFE_INTEGER]) {
        const { response, body } = await postJson(server, '/v1/agents', {
          prompt: { text: 'Invalid memory limit' },
          repo: { url: 'https://github.com/example/repo' },
          model: 'pi-model',
          resourceLimits: { memoryMiB },
        });

        expect(response.status).toBe(400);
        expect(asRecord(body).phase).toBe('validation');
      }

      const aboveConfiguredMaximum = await postJson(server, '/v1/agents', {
        prompt: { text: 'Too much memory' },
        repo: { url: 'https://github.com/example/repo' },
        model: 'pi-model',
        resourceLimits: { memoryMiB: 4097 },
      });
      expect(aboveConfiguredMaximum.response.status).toBe(400);
      expect(aboveConfiguredMaximum.body).toMatchObject({ code: 'invalid_resource_limits', phase: 'validation' });
      expect(String(aboveConfiguredMaximum.body.message)).toContain('resourceLimits.memoryMiB');
      expect(String(aboveConfiguredMaximum.body.message)).not.toContain('memoryBytes');

      for (const resourceLimits of [{ memoryBytes: 512 * 1024 * 1024 }, { memoryMiB: 512, memoryBytes: 512 * 1024 * 1024 }]) {
        const { response, body } = await postJson(server, '/v1/agents', {
          prompt: { text: 'Internal memory limit' },
          repo: { url: 'https://github.com/example/repo' },
          model: 'pi-model',
          resourceLimits,
        });

        expect(response.status).toBe(400);
        expect(asRecord(body).code).toBe('unsupported_field');
      }
    });
  });

  it('rejects create Agent without a model when no global default exists', async () => {
    await withServer({}, async ({ server }) => {
      const { response, body } = await postJson(server, '/v1/agents', {
        prompt: { text: 'Missing model' },
        repo: { url: 'https://github.com/example/repo' },
      });

      expect(response.status).toBe(400);
      expect(asRecord(body).code).toBe('model_required');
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
        expect(asRecord(body).code).toBe('invalid_repo_url');
      }
    });
  });

  it('returns bare ApiError bodies for representative validation and not found failures', async () => {
    await withServer({}, async ({ server }) => {
      const malformedJson = await fetch(`${server.url}/v1/agents`, {
        method: 'POST',
        headers: { ...authHeaders(), 'content-type': 'application/json' },
        body: '{',
      });
      expect(malformedJson.status).toBe(400);
      expect(await malformedJson.json()).toMatchObject({ code: 'invalid_json', phase: 'validation', retryable: false });

      const invalidResourceLimits = await postJson(server, '/v1/agents', {
        prompt: { text: 'Invalid resource limits' },
        repo: { url: 'https://github.com/example/repo' },
        model: 'pi-model',
        resourceLimits: { cpus: 3 },
      });
      expect(invalidResourceLimits.response.status).toBe(400);
      expect(invalidResourceLimits.body).toMatchObject({ code: 'invalid_resource_limits', phase: 'validation', retryable: false });

      const unknownRoute = await fetchJson(server, '/v1/unknown-route');
      expect(unknownRoute.response.status).toBe(404);
      expect(unknownRoute.body).toMatchObject({ code: 'not_found', retryable: false });

      const missingAgent = await fetchJson(server, '/v1/agents/agent-does-not-exist');
      expect(missingAgent.response.status).toBe(404);
      expect(missingAgent.body).toMatchObject({ code: 'agent_not_found', retryable: false });

      const created = await createAgent(server, 'Create agent for missing Run check');
      const missingRun = await fetchJson(server, `/v1/agents/${created.agentId}/runs/run-does-not-exist`);
      expect(missingRun.response.status).toBe(404);
      expect(missingRun.body).toMatchObject({ code: 'run_not_found', retryable: false });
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
      assertAgentSchemaShape(agent);
      expect(asRecord(agent.repo).startingRef).toBe('release/candidate');
      const branch = asRecord(agent.branch);
      expect(branch).toMatchObject({ name: 'user/exact-branch-name', explicit: true, startingRef: 'release/candidate' });
      expect(branch).not.toHaveProperty('isExplicit');
      expect(asRecord(body.run).branch).toMatchObject({ name: 'user/exact-branch-name', explicit: true, startingRef: 'release/candidate' });
      expect(asRecord(asRecord(body.run).branch)).not.toHaveProperty('branchName');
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
        expect(asRecord(body).code).toBe('unsupported_field');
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
      expect(asRecord(body)).toMatchObject({ code: 'agent_busy', retryable: true });
    });
  });

  it('returns newest-first Agent and Run lists', async () => {
    await withServer({}, async ({ server }) => {
      const first = await createAgent(server, 'First Agent');
      await waitForRun(server, first.agentId, first.runId);
      const second = await createAgent(server, 'Second Agent');

      const agentsResponse = await fetchJson(server, '/v1/agents');
      expect(agentsResponse.response.status).toBe(200);
      const agents = asArray(agentsResponse.body).map(asRecord);
      agents.forEach(assertAgentSchemaShape);
      expect(agents.map((agent) => agent.id).slice(0, 2)).toEqual([second.agentId, first.agentId]);

      await waitForRun(server, second.agentId, second.runId);
      const followUp = await postJson(server, `/v1/agents/${first.agentId}/runs`, { prompt: { text: 'Follow-up' } });
      expect(followUp.response.status).toBe(201);
      const followUpRun = asRecord(followUp.body.run);

      const runsResponse = await fetchJson(server, `/v1/agents/${first.agentId}/runs`);
      expect(runsResponse.response.status).toBe(200);
      const runs = asArray(runsResponse.body).map(asRecord);
      runs.forEach((run) => assertRunSchemaShape(run, 'summary'));
      expect(runs.map((run) => run.id).slice(0, 2)).toEqual([followUpRun.id, first.runId]);
      expect(runs[0]).not.toHaveProperty('prompt');
      expect(runs[0]).not.toHaveProperty('branchMetadata');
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

  it('deletes durable Agent state when discard and worker cleanup fail', async () => {
    const removeWorkerCalls: string[] = [];
    const orchestrator: RunOrchestrator = {
      startRun: () => {},
      cancelRun: () => ({ kind: 'not_found' }),
      discardAgentRuns: () => {
        throw new Error('simulated discard cleanup failure');
      },
      close: () => {},
    };
    const workerManager = createTestWorkerManager({
      removeWorkerForAgent: async (agentId: string) => {
        removeWorkerCalls.push(agentId);
        throw new Error('simulated worker cleanup failure');
      },
    });

    await withServer({}, async ({ server, dataDir }) => {
      const { response, body } = await postJson(server, '/v1/agents', {
        prompt: { text: 'Delete me despite cleanup failures' },
        repo: { url: 'https://github.com/example/repo' },
        model: 'pi-model',
        envVars: { SECRET_TOKEN: 'super-secret' },
      });
      expect(response.status).toBe(201);
      const agentId = String(asRecord(body.agent).id);
      const dataPath = agentDataDirectory(dataDir, agentId);
      expect((await fs.stat(dataPath)).isDirectory()).toBe(true);
      expect(server.persistence.repositories.envVars.listForAgent(agentId)).toHaveLength(1);
      server.persistence.repositories.workerContainers.upsert({
        agentId,
        dockerContainerId: 'container-delete-test',
        image: 'pi-cloud-worker:test',
        state: 'running',
      });
      expect(server.persistence.repositories.workerContainers.getForAgent(agentId)).toBeDefined();

      const deleteResponse = await fetch(`${server.url}/v1/agents/${agentId}`, {
        method: 'DELETE',
        headers: authHeaders(),
      });
      expect(deleteResponse.status).toBe(204);
      expect(removeWorkerCalls).toEqual([agentId]);
      expect(server.persistence.repositories.agents.getById(agentId)).toBeUndefined();
      expect(server.persistence.repositories.runs.listForAgent(agentId)).toHaveLength(0);
      expect(server.persistence.repositories.envVars.listForAgent(agentId)).toHaveLength(0);
      expect(server.persistence.repositories.workerContainers.getForAgent(agentId)).toBeUndefined();
      await expect(fs.stat(dataPath)).rejects.toThrow();
    }, { orchestrator, workerManager });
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
      const streamEvents = parseSse(text);
      expect(text).toContain(`id: ${created.runId}:1`);
      expect(streamEvents.map((event) => event.event)).toContain('status');
      expect(streamEvents.map((event) => event.event)).toContain('result');
      const allowedPhases = await readOpenApiPhaseEnum();
      for (const event of streamEvents.filter((item) => item.event === 'status')) {
        const phase = asRecord(event.data).phase;
        if (phase !== undefined && phase !== null) {
          expect(allowedPhases.has(String(phase))).toBe(true);
        }
      }
      expect(streamEvents.at(-1)).toMatchObject({ event: 'done', data: { runId: created.runId, status: 'FINISHED' } });
      expect(text).not.toContain('event: heartbeat');

      const resumedFromComposite = await fetch(`${server.url}/v1/agents/${created.agentId}/runs/${created.runId}/stream`, {
        headers: { ...authHeaders(), 'last-event-id': `${created.runId}:1` },
      });
      expect(resumedFromComposite.status).toBe(200);
      const resumedCompositeText = await resumedFromComposite.text();
      const resumedCompositeEvents = parseSse(resumedCompositeText);
      expect(resumedCompositeText).not.toContain(`id: ${created.runId}:1`);
      expect(resumedCompositeEvents[0]?.id).toBe(`${created.runId}:2`);
      expect(resumedCompositeEvents.at(-1)).toMatchObject({ event: 'done', data: { runId: created.runId, status: 'FINISHED' } });

      const resumedFromNumeric = await fetch(`${server.url}/v1/agents/${created.agentId}/runs/${created.runId}/stream`, {
        headers: { ...authHeaders(), 'last-event-id': '1' },
      });
      expect(resumedFromNumeric.status).toBe(200);
      const resumedNumericText = await resumedFromNumeric.text();
      expect(resumedNumericText).not.toContain(`id: ${created.runId}:1`);
      expect(parseSse(resumedNumericText).at(-1)).toMatchObject({ event: 'done', data: { runId: created.runId, status: 'FINISHED' } });

      for (const lastEventId of ['abc', `${created.runId}:abc`, 'run-other:1', `${created.runId}:9007199254740992`, `${created.runId}:999999`]) {
        await expectInvalidLastEventId(server, created.agentId, created.runId, lastEventId);
      }
    });
  });

  it('cancels an active stub Run', async () => {
    await withServer({}, async ({ server }) => {
      const created = await createAgent(server, 'Cancel me');
      const response = await fetch(`${server.url}/v1/agents/${created.agentId}/runs/${created.runId}/cancel`, {
        method: 'POST',
        headers: authHeaders(),
      });
      const body = asRecord(await response.json());

      expect(response.status).toBe(202);
      assertRunSchemaShape(asRecord(body.run), 'full');
      expect(asRecord(body.run).status).toBe('CANCELLED');
      expect(body.run).not.toHaveProperty('statusReason');
      expect(asRecord(asRecord(body.run).result)).toMatchObject({ status: 'CANCELLED', error: { code: 'user_cancelled' } });

      const stream = await fetch(`${server.url}/v1/agents/${created.agentId}/runs/${created.runId}/stream`, { headers: authHeaders() });
      expect(stream.status).toBe(200);
      expect(parseSse(await stream.text()).at(-1)).toMatchObject({ event: 'done', data: { runId: created.runId, status: 'CANCELLED' } });
    });
  });

  it('does not reject arbitrary JSON cancel bodies with cancel-specific validation', async () => {
    await withServer({}, async ({ server }) => {
      const created = await createAgent(server, 'Cancel with arbitrary body');
      const { response, body } = await postJson(server, `/v1/agents/${created.agentId}/runs/${created.runId}/cancel`, {
        reason: 123,
        extra: true,
      });

      expect(response.status).toBe(202);
      expect(asRecord(body.run).status).toBe('CANCELLED');
    });
  });

  it('returns run_not_cancellable for terminal Runs without validating cancel bodies', async () => {
    await withServer({}, async ({ server }) => {
      const created = await createAgent(server, 'Already terminal');
      await waitForRun(server, created.agentId, created.runId);

      const { response, body } = await postJson(server, `/v1/agents/${created.agentId}/runs/${created.runId}/cancel`, {
        reason: 123,
        extra: true,
      });

      expect(response.status).toBe(409);
      expect(body).toMatchObject({ code: 'run_not_cancellable', retryable: false });
    });
  });

  it('returns the documented finalization-started cancel error payload', async () => {
    await withServer(
      {},
      async ({ server }) => {
        const agent = server.persistence.repositories.agents.create({
          repoUrl: 'https://github.com/example/repo',
          model: 'pi-model',
          workerImage: 'pi-cloud-worker:latest',
        });
        const run = server.persistence.repositories.runs.create({ agentId: agent.id, promptText: 'finalizing' });

        const { response, body } = await postJson(server, `/v1/agents/${agent.id}/runs/${run.id}/cancel`, {
          reason: 123,
          extra: true,
        });

        expect(response.status).toBe(409);
        expect(body).toEqual({
          code: 'run_not_cancellable',
          message: 'Run cannot be cancelled after finalization has started',
          phase: 'git_finalization',
          retryable: false,
        });
      },
      {
        createOrchestrator: ({ persistence }) => ({
          startRun: () => undefined,
          cancelRun: (runId) => {
            const run = persistence.repositories.runs.getById(runId);
            return run === undefined ? { kind: 'not_found' } : { kind: 'not_cancellable', run, reason: 'git_finalization' };
          },
          discardAgentRuns: () => undefined,
          close: () => undefined,
        }),
      },
    );
  });

  it('emits fallback done for terminal Runs missing persisted done without duplicating persisted done', async () => {
    await withServer({}, async ({ server }) => {
      const repositories = server.persistence.repositories;
      const agent = repositories.agents.create({
        repoUrl: 'https://github.com/example/repo',
        model: 'pi-model',
        workerImage: 'pi-cloud-worker:latest',
      });

      const missingDoneRun = repositories.runs.create({ agentId: agent.id, promptText: 'missing done', status: 'FINISHED' });
      repositories.runEvents.append({ runId: missingDoneRun.id, eventName: 'status', data: { status: 'FINISHED', phase: 'seeded' } });
      const resultEvent = repositories.runEvents.append({ runId: missingDoneRun.id, eventName: 'result', data: { status: 'FINISHED' } });
      repositories.runs.updateStatus(missingDoneRun.id, {
        status: 'FINISHED',
        result: { status: 'FINISHED' },
        finishedAt: new Date().toISOString(),
      });

      const fallback = await fetch(`${server.url}/v1/agents/${agent.id}/runs/${missingDoneRun.id}/stream`, {
        headers: { ...authHeaders(), 'last-event-id': `${missingDoneRun.id}:${resultEvent.sequence}` },
      });
      expect(fallback.status).toBe(200);
      expect(parseSse(await fallback.text())).toEqual([{ event: 'done', data: { runId: missingDoneRun.id, status: 'FINISHED' } }]);

      const persistedDoneRun = repositories.runs.create({ agentId: agent.id, promptText: 'persisted done', status: 'FINISHED' });
      repositories.runEvents.append({ runId: persistedDoneRun.id, eventName: 'result', data: { status: 'FINISHED' } });
      repositories.runEvents.append({ runId: persistedDoneRun.id, eventName: 'done', data: { runId: persistedDoneRun.id, status: 'FINISHED' } });
      repositories.runs.updateStatus(persistedDoneRun.id, {
        status: 'FINISHED',
        result: { status: 'FINISHED' },
        finishedAt: new Date().toISOString(),
      });

      const persisted = await fetch(`${server.url}/v1/agents/${agent.id}/runs/${persistedDoneRun.id}/stream`, { headers: authHeaders() });
      expect(persisted.status).toBe(200);
      const persistedEvents = parseSse(await persisted.text());
      expect(persistedEvents.filter((event) => event.event === 'done')).toHaveLength(1);
      expect(persistedEvents.at(-1)).toMatchObject({ event: 'done', data: { runId: persistedDoneRun.id, status: 'FINISHED' } });
    });
  });
});

async function withServer(
  envOverrides: Record<string, string | undefined>,
  fn: (context: { readonly dataDir: string; readonly server: RunningServer }) => Promise<void>,
  serverOptions: Pick<StartServerOptions, 'createOrchestrator' | 'orchestrator' | 'workerManager'> = {},
): Promise<void> {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-cloud-api-'));
  const config = loadConfig(envForDataDir(dataDir, envOverrides));
  const logger = createLogger({ level: 'silent' });
  const server = await startServer(config, logger, {
    reconcileWorkers: false,
    ...serverOptions,
    createOrchestrator: serverOptions.createOrchestrator ?? (({ persistence }) => createStubRunOrchestrator({ repositories: persistence.repositories, logger })),
  });

  try {
    await fn({ dataDir, server });
  } finally {
    await server.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
}

function createTestWorkerManager(overrides: Partial<DockerWorkerManager> = {}): DockerWorkerManager {
  return {
    createIdleWorker: async () => {
      throw new Error('unexpected createIdleWorker call');
    },
    exec: async () => {
      throw new Error('unexpected exec call');
    },
    startAttachedExec: async () => {
      throw new Error('unexpected startAttachedExec call');
    },
    probeImage: async () => {
      throw new Error('unexpected probeImage call');
    },
    probeContainer: async () => {
      throw new Error('unexpected probeContainer call');
    },
    removeWorkerForAgent: async () => false,
    removeContainer: async () => false,
    reconcileLabeledContainers: async () => ({ discovered: 0, removed: 0, failed: 0 }),
    ...overrides,
  };
}

async function expectInvalidLastEventId(server: RunningServer, agentId: string, runId: string, lastEventId: string): Promise<void> {
  const response = await fetch(`${server.url}/v1/agents/${agentId}/runs/${runId}/stream`, {
    headers: { ...authHeaders(), 'last-event-id': lastEventId },
  });

  expect(response.status).toBe(400);
  expect(asRecord(await response.json())).toMatchObject({
    code: 'invalid_last_event_id',
    phase: 'stream',
    retryable: false,
  });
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
    const run = asRecord(body);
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

function assertRunSchemaShape(run: Record<string, unknown>, shape: 'full' | 'summary'): void {
  const expectedKeys = shape === 'full'
    ? ['agentId', 'branch', 'createdAt', 'error', 'finishedAt', 'id', 'prompt', 'result', 'sessionPath', 'startedAt', 'status', 'updatedAt']
    : ['agentId', 'branch', 'createdAt', 'error', 'finishedAt', 'id', 'promptPreview', 'result', 'startedAt', 'status', 'updatedAt'];
  expect(Object.keys(run).sort()).toEqual(expectedKeys);
  expect(run).not.toHaveProperty('statusReason');
  expect(run).not.toHaveProperty('branchMetadata');
  expect(run).not.toHaveProperty('finalization');
  expect(run).not.toHaveProperty('finalAssistantText');

  if (shape === 'full') {
    expect(asRecord(run.prompt)).toEqual({ text: expect.any(String) });
  } else {
    expect(run).not.toHaveProperty('prompt');
  }

  if (run.branch !== null) {
    expect(Object.keys(asRecord(run.branch)).sort()).toEqual(expect.arrayContaining(['explicit', 'name']));
    expect(asRecord(run.branch)).not.toHaveProperty('branchName');
    expect(asRecord(run.branch)).not.toHaveProperty('isExplicit');
  }

  if (run.result !== null) {
    assertRunResultSchemaShape(asRecord(run.result));
  }
}

function assertRunResultSchemaShape(result: Record<string, unknown>): void {
  expect(Object.keys(result).sort()).toEqual(expect.arrayContaining(['status']));
  expect(result).not.toHaveProperty('statusReason');
  expect(result).not.toHaveProperty('commitSha');
  expect(result).not.toHaveProperty('branchName');
  expect(result).not.toHaveProperty('pushed');
  expect(result).not.toHaveProperty('remote');
  expect(result).not.toHaveProperty('headCommit');
  expect(result).not.toHaveProperty('baseCommit');
  expect(result).not.toHaveProperty('gitStateUncertain');

  if (result.branch !== null && result.branch !== undefined) {
    expect(asRecord(result.branch)).not.toHaveProperty('branchName');
    expect(asRecord(result.branch)).not.toHaveProperty('isExplicit');
  }

  if (result.commit !== null && result.commit !== undefined) {
    expect(Object.keys(asRecord(result.commit)).sort()).toEqual(expect.arrayContaining(['sha']));
  }
}

function assertAgentSchemaShape(agent: Record<string, unknown>): void {
  expect(Object.keys(agent).sort()).toEqual([
    'branch',
    'createdAt',
    'envVarNames',
    'id',
    'latestRun',
    'model',
    'name',
    'repo',
    'runtime',
    'updatedAt',
    'worker',
  ]);
  expect(Object.keys(asRecord(agent.repo)).sort()).toEqual(['baseCommit', 'resolvedStartingRef', 'startingRef', 'url']);
  expect(Object.keys(asRecord(agent.runtime)).sort()).toEqual(['resourceLimits', 'setupCommand', 'workerImage']);
  expect(Object.keys(asRecord(agent.worker)).sort()).toEqual(['coldStart', 'containerId', 'idleExpiresAt', 'image', 'state']);

  const resourceLimits = asRecord(asRecord(agent.runtime).resourceLimits);
  expect(Object.keys(resourceLimits).sort()).toEqual(['containerIdleTtlSeconds', 'cpus', 'memoryMiB', 'pids', 'runTimeoutSeconds']);

  if (agent.branch !== null) {
    expect(Object.keys(asRecord(agent.branch)).sort()).toEqual(['baseCommit', 'explicit', 'name', 'resolvedStartingRef', 'startingRef']);
  }

  if (agent.latestRun !== null) {
    expect(Object.keys(asRecord(agent.latestRun)).sort()).toEqual([
      'agentId',
      'branch',
      'createdAt',
      'error',
      'finishedAt',
      'id',
      'promptPreview',
      'result',
      'startedAt',
      'status',
      'updatedAt',
    ]);
  }
}

async function readOpenApiPhaseEnum(): Promise<Set<string>> {
  const openApi = await fs.readFile('docs/human-authored-docs/openapi.yaml', 'utf8');
  const match = openApi.match(/    Phase:\n(?:.*\n)*?      enum:\n((?:        - .+\n)+)/);
  expect(match).not.toBeNull();
  return new Set((match?.[1] ?? '').trim().split('\n').map((line) => line.trim().replace('- ', '')));
}

function parseSse(text: string): readonly SseEvent[] {
  return text
    .replaceAll('\r\n', '\n')
    .split(/\n\n+/)
    .map((block) => block.trim())
    .filter((block) => block.length > 0)
    .map((block) => {
      let id: string | undefined;
      let event = 'message';
      const dataLines: string[] = [];

      for (const line of block.split('\n')) {
        if (line.startsWith('id:')) {
          id = line.slice(3).trim();
        } else if (line.startsWith('event:')) {
          event = line.slice(6).trim();
        } else if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trimStart());
        }
      }

      return {
        ...(id === undefined ? {} : { id }),
        event,
        data: JSON.parse(dataLines.join('\n')) as unknown,
      };
    });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
