import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import type { AgentRecord, RunRecord } from '../../src/persistence/index.js';
import { WORKER_CONTROL_MOUNT_PATH, WORKER_GID, WORKER_REPO_PATH, WORKER_SESSION_MOUNT_PATH, WORKER_UID } from '../../src/workers/index.js';
import {
  CONTROL_PROTOCOL_VERSION,
  LifecycleEventFileTailer,
  initializeRunControlDirectory,
  writeRunControlFiles,
} from '../../src/workspaces/index.js';

describe('control directory JSON writer', () => {
  it('atomically writes current.json and request.json with the active runId', async () => {
    await withTempDir(async (dataDir) => {
      const agent = agentRecord({ branchName: 'pi/example-123', setupCommand: 'pnpm install' });
      const run = runRecord({ id: 'run-active', agentId: agent.id, promptText: 'Make the change' });

      const written = await writeRunControlFiles({
        dataDir,
        agent,
        run,
        coldStart: true,
        deadlineAt: '2026-06-23T12:00:00.000Z',
        resolvedStartingRef: 'main',
        baseCommit: '0123456789abcdef0123456789abcdef01234567',
      });

      const current = JSON.parse(await fs.readFile(written.paths.currentJson, 'utf8')) as Record<string, unknown>;
      const request = JSON.parse(await fs.readFile(written.paths.requestJson, 'utf8')) as Record<string, unknown>;
      expect((await fs.stat(written.paths.currentJson)).mode & 0o777).toBe(0o644);
      expect((await fs.stat(written.paths.requestJson)).mode & 0o777).toBe(0o644);
      expect(current).toMatchObject({
        protocolVersion: CONTROL_PROTOCOL_VERSION,
        agentId: agent.id,
        runId: run.id,
        coldStart: true,
        deadlineAt: '2026-06-23T12:00:00.000Z',
        branchName: 'pi/example-123',
        branchIsExplicit: false,
        baseCommit: '0123456789abcdef0123456789abcdef01234567',
        setupCommand: 'pnpm install',
        paths: {
          repo: WORKER_REPO_PATH,
          control: WORKER_CONTROL_MOUNT_PATH,
          sessions: WORKER_SESSION_MOUNT_PATH,
        },
      });
      expect(request).toMatchObject({
        protocolVersion: CONTROL_PROTOCOL_VERSION,
        agentId: agent.id,
        runId: run.id,
        prompt: { text: 'Make the change' },
        model: agent.model,
        coldStart: true,
        branchIsExplicit: false,
      });
      expect((await fs.readdir(path.dirname(written.paths.requestJson))).filter((entry) => entry.includes('.tmp'))).toEqual([]);
    });
  });

  it('prepares the active Run directory for worker lifecycle writes', async () => {
    await withTempDir(async (dataDir) => {
      const initialized = await initializeRunControlDirectory(dataDir, 'agent-example', 'run-active');
      const stat = await fs.stat(initialized.runDirectory);
      const mode = stat.mode & 0o777;

      expect(
        (mode === 0o770 && stat.uid === WORKER_UID && stat.gid === WORKER_GID) || mode === 0o777,
      ).toBe(true);
    });
  });

  it('initializes a Run directory without deleting prior Run records', async () => {
    await withTempDir(async (dataDir) => {
      const previous = await initializeRunControlDirectory(dataDir, 'agent-example', 'run-previous');
      await fs.writeFile(path.join(previous.runDirectory, 'branch.json'), '{"kept":true}\n');

      const active = await initializeRunControlDirectory(dataDir, 'agent-example', 'run-active');
      await fs.writeFile(path.join(active.runDirectory, 'events.jsonl'), '{"stale":true}\n');

      const initializedAgain = await initializeRunControlDirectory(dataDir, 'agent-example', 'run-active');
      expect(await fs.readFile(path.join(previous.runDirectory, 'branch.json'), 'utf8')).toBe('{"kept":true}\n');
      await expect(fs.readFile(path.join(initializedAgain.runDirectory, 'events.jsonl'), 'utf8')).rejects.toThrow();
    });
  });
});

describe('lifecycle events.jsonl tailer', () => {
  it('polls complete JSONL records and waits for partial lines', async () => {
    await withTempDir(async (dataDir) => {
      const filePath = path.join(dataDir, 'events.jsonl');
      const tailer = new LifecycleEventFileTailer({ filePath });

      expect(await tailer.poll()).toEqual([]);
      await fs.writeFile(filePath, '{"runId":"run-1","phase":"setup"}\n{"runId":"run-1"');
      expect(await tailer.poll()).toEqual([{ runId: 'run-1', phase: 'setup' }]);
      expect(await tailer.poll()).toEqual([]);

      await fs.appendFile(filePath, ',"phase":"agent"}\n');
      expect(await tailer.poll()).toEqual([{ runId: 'run-1', phase: 'agent' }]);
    });
  });
});

async function withTempDir(fn: (dataDir: string) => Promise<void>): Promise<void> {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-cloud-workspaces-'));
  try {
    await fn(dataDir);
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
}

function agentRecord(overrides: Partial<AgentRecord> = {}): AgentRecord {
  const now = '2026-06-23T00:00:00.000Z';
  return {
    id: 'agent-example',
    repoUrl: 'https://github.com/example/repo',
    branchIsExplicit: false,
    model: 'pi-model',
    workerImage: 'pi-cloud-worker:latest',
    resourceLimits: {},
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function runRecord(overrides: Partial<RunRecord> = {}): RunRecord {
  const now = '2026-06-23T00:00:00.000Z';
  return {
    id: 'run-example',
    agentId: 'agent-example',
    promptText: 'Prompt',
    status: 'CREATING',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}
