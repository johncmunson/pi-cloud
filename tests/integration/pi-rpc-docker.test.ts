import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import Docker from 'dockerode';
import { beforeAll, describe, expect, it } from 'vitest';

import { loadConfig, type AppConfig } from '../../src/config/index.js';
import { createLogger } from '../../src/logging/index.js';
import { agentDataPaths, initializePersistence, type AgentRecord, type InitializedPersistence } from '../../src/persistence/index.js';
import {
  createPiRpcProcessManager,
  normalizeWorkerSessionPath,
  persistActiveSessionPath,
} from '../../src/pi-rpc/index.js';
import {
  WORKER_CONTROL_MOUNT_PATH,
  WORKER_LIFECYCLE_EXTENSION_PATH,
  WORKER_REPO_PATH,
  WORKER_SESSION_MOUNT_PATH,
  createDockerWorkerManager,
  type DockerWorkerManager,
} from '../../src/workers/index.js';
import { createWorkspacePreparer } from '../../src/workspaces/index.js';

const runDockerTests = process.env.PI_CLOUD_RUN_DOCKER_TESTS === '1';
const execFileAsync = promisify(execFile);
const docker = new Docker({ socketPath: '/var/run/docker.sock' });
const testWorkerImage = process.env.PI_CLOUD_WORKER_TEST_IMAGE ?? 'pi-cloud-worker:latest';
const testModel = process.env.PI_CLOUD_PI_RPC_TEST_MODEL ?? 'openai-codex/gpt-5.3-codex-spark';
const fixtureRepoUrl = 'https://github.com/pi-cloud-fixture/rpc-repo';

describe.skipIf(!runDockerTests)('Docker Pi RPC integration', () => {
  beforeAll(async () => {
    await docker.ping();
    if (process.env.PI_CLOUD_WORKER_TEST_IMAGE === undefined && process.env.PI_CLOUD_BUILD_WORKER_TEST_IMAGE !== '0') {
      await execFileAsync('npm', ['run', 'build:worker'], { timeout: 10 * 60 * 1000 });
    }
  }, 11 * 60 * 1000);

  it('starts Pi RPC in a prepared repo, verifies lifecycle handshake, and persists session state', async () => {
    await withPreparedWorker(async ({ config, persistence, manager, workerContainerId, agent }) => {
      const run = persistence.repositories.runs.create({ agentId: agent.id, promptText: 'First Pi RPC run' });
      const preparer = createWorkspacePreparer({ config, repositories: persistence.repositories, workerManager: manager });
      const prepared = await preparer.prepareColdFirstRun({ agent, run, workerContainerId });
      const rpcManager = createPiRpcProcessManager({ config, repositories: persistence.repositories, workerManager: manager, logger: createLogger({ level: 'silent' }) });

      const started = await rpcManager.startPiRpcProcess({
        agent: prepared.agent,
        run,
        workerContainerId,
        bootId: 'boot-pi-rpc-test',
        handshakeTimeoutMs: 10_000,
      });

      expect(started.handshake).toMatchObject({
        bootId: 'boot-pi-rpc-test',
        protocolVersion: 1,
        cwd: WORKER_REPO_PATH,
      });

      const state = await started.client.getState({ timeoutMs: 5_000 });
      expect(state.sessionFile).toEqual(expect.stringContaining(WORKER_SESSION_MOUNT_PATH));
      const updated = await persistActiveSessionPath(persistence.repositories, prepared.agent, started.client, { timeoutMs: 5_000 });
      expect(updated.activeSessionPath).toBe(normalizeWorkerSessionPath(state.sessionFile as string));
      expect(updated.activeSessionPath?.startsWith('/')).toBe(false);

      started.client.close();
    });
  }, 11 * 60 * 1000);

  it('fails with worker_missing_lifecycle_extension and removes the worker when the extension is absent', async () => {
    await withPreparedWorker(async ({ config, persistence, manager, workerContainerId, agent }) => {
      const run = persistence.repositories.runs.create({ agentId: agent.id, promptText: 'Missing extension run' });
      const preparer = createWorkspacePreparer({ config, repositories: persistence.repositories, workerManager: manager });
      const prepared = await preparer.prepareColdFirstRun({ agent, run, workerContainerId });
      await expectExecOk(manager.exec(workerContainerId, ['bash', '-lc', `rm -f ${shellQuote(WORKER_LIFECYCLE_EXTENSION_PATH)}`]));
      const rpcManager = createPiRpcProcessManager({ config, repositories: persistence.repositories, workerManager: manager, logger: createLogger({ level: 'silent' }) });

      await expect(
        rpcManager.startPiRpcProcess({
          agent: prepared.agent,
          run,
          workerContainerId,
          bootId: 'boot-missing-extension-test',
          handshakeTimeoutMs: 1_000,
        }),
      ).rejects.toMatchObject({ payload: { code: 'worker_missing_lifecycle_extension' } });
      expect(persistence.repositories.runs.getById(run.id)).toMatchObject({
        status: 'ERROR',
        statusReason: 'worker_missing_lifecycle_extension',
      });
      expect(persistence.repositories.workerContainers.getForAgent(agent.id)).toBeUndefined();
    });
  }, 11 * 60 * 1000);

  it('cold restarts and switches Pi RPC to the stored session file', async () => {
    await withPreparedWorker(async ({ config, persistence, manager, workerContainerId, agent }) => {
      const preparer = createWorkspacePreparer({ config, repositories: persistence.repositories, workerManager: manager });
      const firstRun = persistence.repositories.runs.create({ agentId: agent.id, promptText: 'First run for resume' });
      const firstPrepared = await preparer.prepareColdFirstRun({ agent, run: firstRun, workerContainerId });
      const rpcManager = createPiRpcProcessManager({ config, repositories: persistence.repositories, workerManager: manager, logger: createLogger({ level: 'silent' }) });
      const firstStarted = await rpcManager.startPiRpcProcess({
        agent: firstPrepared.agent,
        run: firstRun,
        workerContainerId,
        bootId: 'boot-resume-first',
        handshakeTimeoutMs: 10_000,
      });
      const sessionAgent = await persistActiveSessionPath(persistence.repositories, firstPrepared.agent, firstStarted.client, { timeoutMs: 5_000 });
      firstStarted.client.close();
      persistence.repositories.runs.updateStatus(firstRun.id, { status: 'FINISHED', finishedAt: new Date().toISOString() });
      await manager.removeWorkerForAgent(agent.id);

      const secondWorker = await manager.createIdleWorker(sessionAgent);
      await configureFixtureRewrite(manager, secondWorker.dockerContainerId);
      const followUpRun = persistence.repositories.runs.create({ agentId: agent.id, promptText: 'Resume run' });
      const followUpPrepared = await preparer.prepareColdFollowUp({
        agent: sessionAgent,
        run: followUpRun,
        workerContainerId: secondWorker.dockerContainerId,
      });

      const secondStarted = await rpcManager.startPiRpcProcess({
        agent: followUpPrepared.agent,
        run: followUpRun,
        workerContainerId: secondWorker.dockerContainerId,
        bootId: 'boot-resume-second',
        resumeFromActiveSession: true,
        handshakeTimeoutMs: 10_000,
      });
      const resumedState = await secondStarted.client.getState({ timeoutMs: 5_000 });
      expect(normalizeWorkerSessionPath(resumedState.sessionFile as string)).toBe(sessionAgent.activeSessionPath);
      secondStarted.client.close();
    });
  }, 11 * 60 * 1000);
});

async function withPreparedWorker(
  fn: (context: {
    readonly dataDir: string;
    readonly config: AppConfig;
    readonly persistence: InitializedPersistence;
    readonly manager: DockerWorkerManager;
    readonly workerContainerId: string;
    readonly agent: AgentRecord;
  }) => Promise<void>,
): Promise<void> {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-cloud-pi-rpc-docker-'));
  const config = loadConfig({
    PI_CLOUD_API_TOKEN: 'dev-api-token-123',
    PI_CLOUD_ENCRYPTION_KEY: 'x'.repeat(32),
    PI_CLOUD_DATA_DIR: dataDir,
    PI_CLOUD_WORKER_IMAGE: testWorkerImage,
    PI_CLOUD_LOG_LEVEL: 'silent',
  });
  const persistence = initializePersistence({ dataDir, encryptionKey: config.encryptionKey, reconcileActiveRuns: false });
  const manager = createDockerWorkerManager({ config, repositories: persistence.repositories, logger: createLogger({ level: 'silent' }), docker });
  const agent = persistence.repositories.agents.create({
    repoUrl: fixtureRepoUrl,
    branchName: 'pi/rpc-resume',
    branchIsExplicit: true,
    model: testModel,
    workerImage: testWorkerImage,
  });
  let workerContainerId: string | undefined;

  try {
    await createFixtureRepoInAgentControlDir(dataDir, agent.id);
    const worker = await manager.createIdleWorker(agent);
    workerContainerId = worker.dockerContainerId;
    await configureFixtureRewrite(manager, workerContainerId);
    await fn({ dataDir, config, persistence, manager, workerContainerId, agent });
  } finally {
    await manager.removeWorkerForAgent(agent.id).catch(() => undefined);
    if (workerContainerId !== undefined) {
      await manager.removeContainer(workerContainerId).catch(() => undefined);
    }
    persistence.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
}

async function createFixtureRepoInAgentControlDir(dataDir: string, agentId: string): Promise<void> {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-cloud-rpc-git-fixture-'));
  const source = path.join(tempRoot, 'source');
  const bare = path.join(agentDataPaths(dataDir, agentId).control, 'fixtures', 'repo.git');

  try {
    await fs.mkdir(path.dirname(bare), { recursive: true });
    await git(['init', source]);
    await git(['config', 'user.name', 'Test User'], source);
    await git(['config', 'user.email', 'test@example.com'], source);
    await git(['checkout', '-b', 'main'], source);
    await fs.writeFile(path.join(source, 'README.md'), 'hello from pi rpc fixture\n');
    await git(['add', 'README.md'], source);
    await git(['commit', '-m', 'initial commit'], source);
    await git(['clone', '--bare', source, bare]);
    await git(['symbolic-ref', 'HEAD', 'refs/heads/main'], bare);
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
}

async function configureFixtureRewrite(manager: DockerWorkerManager, containerId: string): Promise<void> {
  await expectExecOk(manager.exec(containerId, ['git', 'config', '--global', 'protocol.file.allow', 'always']));
  await expectExecOk(manager.exec(containerId, ['git', 'config', '--global', '--add', 'safe.directory', '*']));
  await expectExecOk(
    manager.exec(containerId, [
      'git',
      'config',
      '--global',
      '--add',
      `url.file://${WORKER_CONTROL_MOUNT_PATH}/fixtures/repo.git.insteadOf`,
      fixtureRepoUrl,
    ]),
  );
}

async function expectExecOk(resultPromise: Promise<{ readonly exitCode: number | null; readonly stdout: string; readonly stderr: string }>): Promise<void> {
  const result = await resultPromise;
  if (result.exitCode !== 0) {
    throw new Error(`Worker exec failed with ${result.exitCode}: ${result.stdout}\n${result.stderr}`);
  }
}

async function git(args: readonly string[], cwd?: string): Promise<void> {
  await execFileAsync('git', [...args], { cwd });
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}
