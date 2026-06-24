import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

import { describe, expect, it } from 'vitest';

import { loadConfig } from '../../src/config/index.js';
import { initializePersistence, type AgentRecord } from '../../src/persistence/index.js';
import {
  BoundedTailBuffer,
  JsonlObjectParser,
  JsonlParseError,
  PI_RPC_LIFECYCLE_PROTOCOL_VERSION,
  buildPiRpcEnvironment,
  createPiRpcProcessManager,
  lifecycleHandshakePath,
  normalizeWorkerSessionPath,
  persistActiveSessionPathFromState,
  waitForLifecycleHandshake,
  workerSessionPathFromRelative,
} from '../../src/pi-rpc/index.js';
import { WORKER_REPO_PATH, WORKER_SESSION_MOUNT_PATH, type DockerWorkerManager } from '../../src/workers/index.js';

describe('Pi RPC JSONL parser', () => {
  it('handles partial chunks, multiple records, LF delimiters, and trailing carriage returns', () => {
    const parser = new JsonlObjectParser();

    expect(parser.push('{"type":"response"')).toEqual([]);
    expect(parser.push(',"success":true}\n{"type":"agent_start"}\r\n')).toEqual([
      { type: 'response', success: true },
      { type: 'agent_start' },
    ]);
  });

  it('reports malformed JSONL records with line diagnostics', () => {
    expect(() => new JsonlObjectParser().push('{"ok":true}\nnot-json\n')).toThrow(JsonlParseError);

    try {
      new JsonlObjectParser().push('{"ok":true}\nnot-json\n');
      throw new Error('expected parser to fail');
    } catch (error) {
      expect(error).toBeInstanceOf(JsonlParseError);
      expect((error as JsonlParseError).line).toBe('not-json');
      expect((error as JsonlParseError).lineNumber).toBe(2);
    }
  });
});

describe('bounded stderr tail capture', () => {
  it('preserves tail diagnostics when output exceeds the limit', () => {
    const buffer = new BoundedTailBuffer(8);
    buffer.append('first-');
    buffer.append('important-tail');

    expect(buffer.truncated).toBe(true);
    expect(buffer.output).toBe('ant-tail');
  });
});

describe('Pi session path normalization', () => {
  it('stores worker session paths relative to the mounted session root', () => {
    expect(normalizeWorkerSessionPath(`${WORKER_SESSION_MOUNT_PATH}/--workspace-repo--/session.jsonl`)).toBe(
      '--workspace-repo--/session.jsonl',
    );
    expect(workerSessionPathFromRelative('--workspace-repo--/session.jsonl')).toBe(
      `${WORKER_SESSION_MOUNT_PATH}/--workspace-repo--/session.jsonl`,
    );
  });

  it('rejects session paths outside the Agent session root', () => {
    expect(() => normalizeWorkerSessionPath('/tmp/session.jsonl')).toThrow(/outside the Agent session root/);
    expect(() => normalizeWorkerSessionPath(`${WORKER_SESSION_MOUNT_PATH}/../control/current.json`)).toThrow(
      /outside the Agent session root/,
    );
    expect(() => workerSessionPathFromRelative('../control/current.json')).toThrow(/escapes/);
  });
});

describe('lifecycle startup handshake', () => {
  it('accepts a matching lifecycle-loaded.json file', async () => {
    await withTempDir(async (dataDir) => {
      const filePath = lifecycleHandshakePath(dataDir, 'agent-handshake');
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      await fs.writeFile(
        filePath,
        JSON.stringify({
          bootId: 'boot-123',
          protocolVersion: PI_RPC_LIFECYCLE_PROTOCOL_VERSION,
          extensionVersion: 'test',
          cwd: WORKER_REPO_PATH,
        }),
      );

      await expect(
        waitForLifecycleHandshake({ dataDir, agentId: 'agent-handshake', bootId: 'boot-123', timeoutMs: 10, pollIntervalMs: 1 }),
      ).resolves.toMatchObject({ bootId: 'boot-123', protocolVersion: PI_RPC_LIFECYCLE_PROTOCOL_VERSION });
    });
  });

  it('rejects a missing or mismatched lifecycle handshake with the worker error code', async () => {
    await withTempDir(async (dataDir) => {
      await expect(
        waitForLifecycleHandshake({ dataDir, agentId: 'agent-missing', bootId: 'boot-expected', timeoutMs: 5, pollIntervalMs: 1 }),
      ).rejects.toMatchObject({ payload: { code: 'worker_missing_lifecycle_extension', phase: 'worker' } });
    });
  });
});

describe('Pi RPC process manager', () => {
  it('marks the Run errored and removes the worker when lifecycle handshake is missing', async () => {
    await withTempPersistence(async ({ dataDir, repositories, agent }) => {
      const config = loadConfig({
        PI_CLOUD_API_TOKEN: 'dev-api-token-123',
        PI_CLOUD_ENCRYPTION_KEY: 'x'.repeat(32),
        PI_CLOUD_DATA_DIR: dataDir,
      });
      const run = repositories.runs.create({ agentId: agent.id, promptText: 'Prompt' });
      let removedAgentId: string | undefined;
      const workerManager: DockerWorkerManager = {
        createIdleWorker: async () => {
          throw new Error('not used');
        },
        exec: async () => {
          throw new Error('not used');
        },
        startAttachedExec: async () => {
          const stream = new PassThrough();
          return {
            execId: 'exec-test',
            stream,
            demux: () => undefined,
            inspect: async () => ({ running: true, exitCode: null, pid: 123 }),
          };
        },
        probeImage: async () => ({ image: 'test', compatible: true, labels: {}, issues: [] }),
        probeContainer: async () => ({ compatible: true, checks: [] }),
        removeWorkerForAgent: async (agentId: string) => {
          removedAgentId = agentId;
          return true;
        },
        removeContainer: async () => false,
        reconcileLabeledContainers: async () => ({ discovered: 0, removed: 0, failed: 0 }),
      };
      const manager = createPiRpcProcessManager({ config, repositories, workerManager });

      await expect(
        manager.startPiRpcProcess({ agent, run, workerContainerId: 'container-test', bootId: 'boot-missing', handshakeTimeoutMs: 1 }),
      ).rejects.toMatchObject({ payload: { code: 'worker_missing_lifecycle_extension' } });

      expect(removedAgentId).toBe(agent.id);
      expect(repositories.runs.getById(run.id)).toMatchObject({
        status: 'ERROR',
        statusReason: 'worker_missing_lifecycle_extension',
      });
    });
  });
});

describe('Pi RPC environment and session persistence', () => {
  it('builds a Pi launch environment with boot metadata and redacted secrets', async () => {
    await withTempPersistence(async ({ dataDir, repositories, agent }) => {
      repositories.envVars.createMany(agent.id, { GITHUB_TOKEN: 'agent-secret-token', OPENAI_API_KEY: 'openai-secret' });
      const run = repositories.runs.create({ agentId: agent.id, promptText: 'Prompt' });
      const config = loadConfig({
        PI_CLOUD_API_TOKEN: 'dev-api-token-123',
        PI_CLOUD_ENCRYPTION_KEY: 'x'.repeat(32),
        PI_CLOUD_DATA_DIR: dataDir,
        PI_CLOUD_GITHUB_TOKEN: 'server-secret-token',
      });

      const environment = buildPiRpcEnvironment({ config, repositories, agent, run, bootId: 'boot-env' });

      expect(environment.env).toMatchObject({
        HOME: '/home/pi-cloud',
        PI_CLOUD_AGENT_ID: agent.id,
        PI_CLOUD_RUN_ID: run.id,
        PI_CLOUD_WORKER_BOOT_ID: 'boot-env',
        GITHUB_TOKEN: 'agent-secret-token',
        PI_CLOUD_GITHUB_TOKEN: 'agent-secret-token',
      });
      expect(environment.gitAuthTokenSource).toBe('agent');
      expect(environment.redactedEnv.GITHUB_TOKEN).toBe('[REDACTED]');
      expect(environment.redactedEnv.PI_CLOUD_GITHUB_TOKEN).toBe('[REDACTED]');
    });
  });

  it('persists active session paths from get_state relative to the session root', async () => {
    await withTempPersistence(async ({ repositories, agent }) => {
      const updated = await persistActiveSessionPathFromState(repositories, agent.id, {
        sessionFile: `${WORKER_SESSION_MOUNT_PATH}/--workspace-repo--/2026-session.jsonl`,
      });

      expect(updated.activeSessionPath).toBe('--workspace-repo--/2026-session.jsonl');
      expect(repositories.agents.getById(agent.id)?.activeSessionPath).toBe('--workspace-repo--/2026-session.jsonl');
    });
  });
});

async function withTempDir(fn: (dataDir: string) => Promise<void>): Promise<void> {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-cloud-pi-rpc-'));
  try {
    await fn(dataDir);
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
}

async function withTempPersistence(
  fn: (context: {
    readonly dataDir: string;
    readonly repositories: ReturnType<typeof initializePersistence>['repositories'];
    readonly agent: AgentRecord;
  }) => Promise<void>,
): Promise<void> {
  await withTempDir(async (dataDir) => {
    const persistence = initializePersistence({ dataDir, encryptionKey: 'x'.repeat(32), reconcileActiveRuns: false });
    try {
      const agent = persistence.repositories.agents.create({
        repoUrl: 'https://github.com/example/repo',
        model: 'openai-codex/gpt-5.3-codex-spark',
        workerImage: 'pi-cloud-worker:latest',
      });
      await fn({ dataDir, repositories: persistence.repositories, agent });
    } finally {
      persistence.close();
    }
  });
}
