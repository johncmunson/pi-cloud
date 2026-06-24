import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import Docker from 'dockerode';
import { beforeAll, describe, expect, it } from 'vitest';

import { loadConfig } from '../../src/config/index.js';
import { createLogger } from '../../src/logging/index.js';
import { initializePersistence, type InitializedPersistence } from '../../src/persistence/index.js';
import {
  WORKER_CONTROL_MOUNT_PATH,
  WORKER_SESSION_MOUNT_PATH,
  WORKER_UID,
  createDockerWorkerManager,
  workerContainerLabels,
  type DockerWorkerManager,
} from '../../src/workers/index.js';

const runDockerTests = process.env.PI_CLOUD_RUN_DOCKER_TESTS === '1';
const execFileAsync = promisify(execFile);
const docker = new Docker({ socketPath: '/var/run/docker.sock' });
const testWorkerImage = process.env.PI_CLOUD_WORKER_TEST_IMAGE ?? 'pi-cloud-worker:latest';
const incompatibleImage = process.env.PI_CLOUD_INCOMPATIBLE_WORKER_TEST_IMAGE ?? 'alpine:3.20';

describe.skipIf(!runDockerTests)('Docker worker manager integration', () => {
  beforeAll(async () => {
    await docker.ping();
    if (process.env.PI_CLOUD_WORKER_TEST_IMAGE === undefined && process.env.PI_CLOUD_BUILD_WORKER_TEST_IMAGE !== '0') {
      await execFileAsync('npm', ['run', 'build:worker'], { timeout: 10 * 60 * 1000 });
    }
  }, 11 * 60 * 1000);

  it('creates, probes, execs, and removes a default worker with writable Agent mounts', async () => {
    await withWorkerManager(async ({ persistence, manager }) => {
      const agent = persistence.repositories.agents.create({
        repoUrl: 'https://github.com/example/repo',
        model: 'test-model',
        workerImage: testWorkerImage,
      });

      const worker = await manager.createIdleWorker(agent);
      try {
        expect(worker.dockerContainerId).toBeTypeOf('string');
        expect(worker.state).toBe('running');
        expect(worker.probe).toMatchObject({ compatible: true });

        const versionProbe = await manager.exec(worker.dockerContainerId, ['bash', '-lc', 'git --version && pi --version']);
        expect(versionProbe.exitCode).toBe(0);
        expect(versionProbe.stdout).toContain('git version');

        const writeProbe = await manager.exec(worker.dockerContainerId, [
          'bash',
          '-lc',
          `id -u && touch ${WORKER_SESSION_MOUNT_PATH}/session-write && touch ${WORKER_CONTROL_MOUNT_PATH}/control-write`,
        ]);
        expect(writeProbe.exitCode).toBe(0);
        expect(writeProbe.stdout.trim().split('\n')[0]).toBe(String(WORKER_UID));
      } finally {
        await manager.removeWorkerForAgent(agent.id);
      }
    });
  }, 11 * 60 * 1000);

  it('does not mount the Docker socket into workers', async () => {
    await withWorkerManager(async ({ persistence, manager }) => {
      const agent = persistence.repositories.agents.create({
        repoUrl: 'https://github.com/example/repo',
        model: 'test-model',
        workerImage: testWorkerImage,
      });
      const worker = await manager.createIdleWorker(agent);
      try {
        const inspect = await docker.getContainer(worker.dockerContainerId).inspect();
        expect(inspect.Mounts.some((mount) => mount.Source === '/var/run/docker.sock' || mount.Destination === '/var/run/docker.sock')).toBe(
          false,
        );
      } finally {
        await manager.removeWorkerForAgent(agent.id);
      }
    });
  }, 11 * 60 * 1000);

  it('fails incompatible custom images with worker_image_incompatible', async () => {
    await withWorkerManager(async ({ persistence, manager }) => {
      await pullImage(incompatibleImage);
      const agent = persistence.repositories.agents.create({
        repoUrl: 'https://github.com/example/repo',
        model: 'test-model',
        workerImage: incompatibleImage,
      });

      await expect(manager.createIdleWorker(agent)).rejects.toMatchObject({
        payload: { code: 'worker_image_incompatible' },
      });
    });
  }, 5 * 60 * 1000);

  it('startup reconciliation removes labeled workers and ignores unlabeled containers', async () => {
    await withWorkerManager(async ({ persistence, manager }) => {
      await pullImage(incompatibleImage);
      const agent = persistence.repositories.agents.create({
        repoUrl: 'https://github.com/example/repo',
        model: 'test-model',
        workerImage: testWorkerImage,
      });
      const labeled = await docker.createContainer({
        Image: incompatibleImage,
        Cmd: ['sleep', '300'],
        Labels: { ...workerContainerLabels(agent.id) },
      });
      const unlabeled = await docker.createContainer({ Image: incompatibleImage, Cmd: ['sleep', '300'] });

      try {
        await labeled.start();
        await unlabeled.start();
        persistence.repositories.workerContainers.upsert({
          agentId: agent.id,
          dockerContainerId: labeled.id,
          image: incompatibleImage,
          state: 'running',
        });

        const result = await manager.reconcileLabeledContainers();
        expect(result.discovered).toBeGreaterThanOrEqual(1);
        expect(result.removed).toBeGreaterThanOrEqual(1);
        expect(persistence.repositories.workerContainers.getForAgent(agent.id)).toBeUndefined();
        await expect(docker.getContainer(labeled.id).inspect()).rejects.toThrow();
        expect((await docker.getContainer(unlabeled.id).inspect()).State.Running).toBe(true);
      } finally {
        await docker.getContainer(unlabeled.id).remove({ force: true }).catch(() => undefined);
        await docker.getContainer(labeled.id).remove({ force: true }).catch(() => undefined);
      }
    });
  }, 5 * 60 * 1000);
});

async function withWorkerManager(
  fn: (context: {
    readonly dataDir: string;
    readonly persistence: InitializedPersistence;
    readonly manager: DockerWorkerManager;
  }) => Promise<void>,
): Promise<void> {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-cloud-workers-'));
  const config = loadConfig({
    PI_CLOUD_API_TOKEN: 'dev-api-token-123',
    PI_CLOUD_ENCRYPTION_KEY: 'x'.repeat(32),
    PI_CLOUD_DATA_DIR: dataDir,
    PI_CLOUD_WORKER_IMAGE: testWorkerImage,
    PI_CLOUD_LOG_LEVEL: 'silent',
  });
  const persistence = initializePersistence({ dataDir, encryptionKey: config.encryptionKey, reconcileActiveRuns: false });
  const manager = createDockerWorkerManager({ config, repositories: persistence.repositories, logger: createLogger({ level: 'silent' }), docker });

  try {
    await fn({ dataDir, persistence, manager });
  } finally {
    persistence.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
}

async function pullImage(image: string): Promise<void> {
  try {
    await docker.getImage(image).inspect();
    return;
  } catch {
    // Continue to pull below.
  }

  const stream = await docker.pull(image);
  await new Promise<void>((resolve, reject) => {
    docker.modem.followProgress(stream, (error: Error | null) => {
      if (error !== null) {
        reject(error);
        return;
      }

      resolve();
    });
  });
}
