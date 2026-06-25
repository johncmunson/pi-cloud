import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  RUN_STATUSES,
  agentDataPaths,
  applyMigrations,
  initializePersistence,
  reconcileRunsAfterControlPlaneRestart,
  type InitializedPersistence,
} from '../../src/persistence/index.js';

const ENCRYPTION_KEY = 'integration-test-encryption-key-material-32-bytes';

describe('SQLite persistence', () => {
  it('applies migrations to an empty database and can re-run them safely', async () => {
    await withPersistence(async ({ persistence }) => {
      expect(persistence.appliedMigrations).toEqual(['0001_initial_persistence']);
      expect(applyMigrations(persistence.db)).toEqual([]);

      expect(pragmaNumber(persistence, 'foreign_keys')).toBe(1);
      expect(pragmaNumber(persistence, 'busy_timeout')).toBe(5_000);
      expect(pragmaString(persistence, 'journal_mode')).toBe('wal');
    });
  });

  it('creates deterministic Agent data directories under the data dir', async () => {
    await withPersistence(async ({ dataDir, persistence }) => {
      const agent = createAgent(persistence);
      const paths = agentDataPaths(dataDir, agent.id);

      expect(paths.root).toBe(path.join(dataDir, 'agents', agent.id));
      expect((await fs.stat(paths.sessions)).isDirectory()).toBe(true);
      expect((await fs.stat(paths.controlRuns)).isDirectory()).toBe(true);
    });
  });

  it('supports every durable Run status', async () => {
    await withPersistence(async ({ persistence }) => {
      for (const status of RUN_STATUSES) {
        const agent = createAgent(persistence);
        const run = persistence.repositories.runs.create({ agentId: agent.id, promptText: `prompt ${status}`, status });

        expect(run.status).toBe(status);
      }
    });
  });

  it('enforces one active Run per Agent with a partial unique SQLite index', async () => {
    await withPersistence(async ({ persistence }) => {
      const agent = createAgent(persistence);
      const firstRun = persistence.repositories.runs.create({ agentId: agent.id, promptText: 'first' });

      expect(() => persistence.repositories.runs.create({ agentId: agent.id, promptText: 'second' })).toThrow(/constraint|unique/i);

      persistence.repositories.runs.updateStatus(firstRun.id, {
        status: 'FINISHED',
        finishedAt: new Date().toISOString(),
        result: { noChanges: true },
      });

      const followUp = persistence.repositories.runs.create({ agentId: agent.id, promptText: 'follow-up' });
      expect(followUp.status).toBe('CREATING');
    });
  });

  it('marks active Runs ERROR(control_plane_restarted) idempotently', async () => {
    await withPersistence(async ({ persistence }) => {
      const creatingAgent = createAgent(persistence);
      const runningAgent = createAgent(persistence);
      const finishedAgent = createAgent(persistence);
      const creatingRun = persistence.repositories.runs.create({ agentId: creatingAgent.id, promptText: 'creating' });
      const runningRun = persistence.repositories.runs.create({ agentId: runningAgent.id, promptText: 'running', status: 'RUNNING' });
      const finishedRun = persistence.repositories.runs.create({ agentId: finishedAgent.id, promptText: 'finished', status: 'FINISHED' });

      expect(reconcileRunsAfterControlPlaneRestart(persistence.repositories.runs)).toEqual({ runsMarkedErrored: 2 });
      expect(reconcileRunsAfterControlPlaneRestart(persistence.repositories.runs)).toEqual({ runsMarkedErrored: 0 });

      expect(persistence.repositories.runs.getById(creatingRun.id)).toMatchObject({
        status: 'ERROR',
        statusReason: 'control_plane_restarted',
        result: { status: 'ERROR', statusReason: 'control_plane_restarted' },
      });
      expect(persistence.repositories.runs.getById(runningRun.id)).toMatchObject({
        status: 'ERROR',
        statusReason: 'control_plane_restarted',
        result: { status: 'ERROR', statusReason: 'control_plane_restarted' },
      });
      expect(persistence.repositories.runs.getById(finishedRun.id)).toMatchObject({ status: 'FINISHED' });
    });
  });

  it('startup reconciliation emits terminal stream events for restarted active Runs', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-cloud-restart-events-'));
    const first = initializePersistence({ dataDir, encryptionKey: ENCRYPTION_KEY, reconcileActiveRuns: false });
    const agent = createAgent(first);
    const run = first.repositories.runs.create({ agentId: agent.id, promptText: 'running when restarted', status: 'RUNNING' });
    first.close();

    const restarted = initializePersistence({ dataDir, encryptionKey: ENCRYPTION_KEY });
    try {
      expect(restarted.restartedRunsMarkedErrored).toBe(1);
      expect(restarted.repositories.runs.getById(run.id)).toMatchObject({ status: 'ERROR', statusReason: 'control_plane_restarted' });
      const events = restarted.repositories.runEvents.listForRun(run.id);
      expect(events.map((event) => event.eventName)).toEqual(['error', 'result', 'done']);
      expect(events.find((event) => event.eventName === 'done')?.data).toEqual({ runId: run.id, status: 'ERROR' });
    } finally {
      restarted.close();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  it('encrypts Agent env var values at rest and omits plaintext from default read models', async () => {
    await withPersistence(async ({ persistence }) => {
      const agent = createAgent(persistence);
      const secretValue = 'github-secret-value';

      const readModels = persistence.repositories.envVars.createMany(agent.id, {
        GITHUB_TOKEN: secretValue,
        SAFE_NAME: 'safe-secret',
      });
      const rawRows = persistence.db.prepare('SELECT * FROM env_vars').all() as unknown[];

      expect(JSON.stringify(rawRows)).not.toContain(secretValue);
      expect(JSON.stringify(readModels)).not.toContain(secretValue);
      expect(readModels.map((envVar) => envVar.name)).toEqual(['GITHUB_TOKEN', 'SAFE_NAME']);
      expect(persistence.repositories.envVars.decryptForAgent(agent.id)).toEqual({
        GITHUB_TOKEN: secretValue,
        SAFE_NAME: 'safe-secret',
      });
    });
  });

  it('cascades dependent database rows when an Agent is deleted', async () => {
    await withPersistence(async ({ persistence }) => {
      const agent = createAgent(persistence);
      const run = persistence.repositories.runs.create({ agentId: agent.id, promptText: 'work' });
      persistence.repositories.envVars.createMany(agent.id, { GITHUB_TOKEN: 'github-secret-value' });
      persistence.repositories.runEvents.append({ runId: run.id, eventName: 'status', data: { status: 'CREATING' } });
      persistence.repositories.rawPiEvents.append({ runId: run.id, source: 'rpc', event: { jsonrpc: '2.0' } });
      persistence.repositories.workerContainers.upsert({
        agentId: agent.id,
        dockerContainerId: 'container-1',
        image: 'pi-cloud-worker:latest',
        state: 'running',
      });

      expect(persistence.repositories.agents.delete(agent.id)).toBe(true);

      expect(tableCount(persistence, 'agents')).toBe(0);
      expect(tableCount(persistence, 'runs')).toBe(0);
      expect(tableCount(persistence, 'run_events')).toBe(0);
      expect(tableCount(persistence, 'raw_pi_events')).toBe(0);
      expect(tableCount(persistence, 'env_vars')).toBe(0);
      expect(tableCount(persistence, 'worker_containers')).toBe(0);
    });
  });
});

async function withPersistence(
  fn: (context: { readonly dataDir: string; readonly persistence: InitializedPersistence }) => Promise<void> | void,
): Promise<void> {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-cloud-persistence-'));
  const persistence = initializePersistence({ dataDir, encryptionKey: ENCRYPTION_KEY, reconcileActiveRuns: false });

  try {
    await fn({ dataDir, persistence });
  } finally {
    persistence.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
}

function createAgent(persistence: InitializedPersistence) {
  return persistence.repositories.agents.create({
    repoUrl: 'https://github.com/example/repo',
    model: 'test-model',
    workerImage: 'pi-cloud-worker:latest',
  });
}

function pragmaNumber(persistence: InitializedPersistence, name: 'foreign_keys' | 'busy_timeout'): number {
  const row = persistence.db.prepare(`PRAGMA ${name}`).get() as unknown as Record<string, number>;
  return row[name === 'busy_timeout' ? 'timeout' : name] ?? 0;
}

function pragmaString(persistence: InitializedPersistence, name: 'journal_mode'): string {
  const row = persistence.db.prepare(`PRAGMA ${name}`).get() as unknown as Record<string, string>;
  return row[name] ?? '';
}

function tableCount(
  persistence: InitializedPersistence,
  tableName: 'agents' | 'runs' | 'run_events' | 'raw_pi_events' | 'env_vars' | 'worker_containers',
): number {
  const row = persistence.db.prepare(`SELECT COUNT(*) AS count FROM ${tableName}`).get() as unknown as { readonly count: number | bigint };
  return typeof row.count === 'bigint' ? Number(row.count) : row.count;
}
