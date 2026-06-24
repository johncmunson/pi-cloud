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
import { WORKER_CONTROL_MOUNT_PATH, WORKER_REPO_PATH, createDockerWorkerManager, type DockerWorkerManager } from '../../src/workers/index.js';
import { createWorkspacePreparer } from '../../src/workspaces/index.js';

const runDockerTests = process.env.PI_CLOUD_RUN_DOCKER_TESTS === '1';
const execFileAsync = promisify(execFile);
const docker = new Docker({ socketPath: '/var/run/docker.sock' });
const testWorkerImage = process.env.PI_CLOUD_WORKER_TEST_IMAGE ?? 'pi-cloud-worker:latest';
const fixtureRepoUrl = 'https://github.com/pi-cloud-fixture/repo';

describe.skipIf(!runDockerTests)('Docker Git workspace preparation integration', () => {
  beforeAll(async () => {
    await docker.ping();
    if (process.env.PI_CLOUD_WORKER_TEST_IMAGE === undefined && process.env.PI_CLOUD_BUILD_WORKER_TEST_IMAGE !== '0') {
      await execFileAsync('npm', ['run', 'build:worker'], { timeout: 10 * 60 * 1000 });
    }
  }, 11 * 60 * 1000);

  it('clones a GitHub HTTPS fixture URL, resolves the default branch, captures base commit, and writes control files', async () => {
    await withPreparedWorker({}, async ({ config, persistence, manager, workerContainerId, agent, fixture }) => {
      const run = persistence.repositories.runs.create({ agentId: agent.id, promptText: 'First run prompt' });
      const preparer = createWorkspacePreparer({ config, repositories: persistence.repositories, workerManager: manager });

      const prepared = await preparer.prepareColdFirstRun({ agent, run, workerContainerId, deadlineAt: '2026-06-23T12:00:00.000Z' });

      expect(prepared.resolvedStartingRef).toBe('main');
      expect(prepared.baseCommit).toBe(fixture.mainCommit);
      expect(persistence.repositories.agents.getById(agent.id)).toMatchObject({
        resolvedStartingRef: 'main',
        baseCommit: fixture.mainCommit,
      });

      const probe = await manager.exec(workerContainerId, [
        'bash',
        '-lc',
        `git -C ${WORKER_REPO_PATH} rev-parse HEAD && git -C ${WORKER_REPO_PATH} remote get-url origin`,
      ]);
      expect(probe.exitCode).toBe(0);
      expect(probe.stdout).toContain(fixture.mainCommit);
      expect(probe.stdout).not.toContain('PI_CLOUD_GITHUB_TOKEN');
      expect(probe.stdout).not.toContain('x-access-token@');

      const current = JSON.parse(await fs.readFile(prepared.controlFiles.paths.currentJson, 'utf8')) as Record<string, unknown>;
      const request = JSON.parse(await fs.readFile(prepared.controlFiles.paths.requestJson, 'utf8')) as Record<string, unknown>;
      expect(current).toMatchObject({ agentId: agent.id, runId: run.id, baseCommit: fixture.mainCommit });
      expect(request).toMatchObject({ agentId: agent.id, runId: run.id, prompt: { text: 'First run prompt' } });
    });
  }, 11 * 60 * 1000);

  it('fails an explicit nonexistent starting ref with a structured Git error', async () => {
    await withPreparedWorker({ startingRef: 'does-not-exist' }, async ({ config, persistence, manager, workerContainerId, agent }) => {
      const run = persistence.repositories.runs.create({ agentId: agent.id, promptText: 'Bad ref prompt' });
      const preparer = createWorkspacePreparer({ config, repositories: persistence.repositories, workerManager: manager });

      await expect(preparer.prepareColdFirstRun({ agent, run, workerContainerId })).rejects.toMatchObject({
        payload: { code: 'git_starting_ref_not_found', phase: 'git_checkout' },
      });
    });
  }, 11 * 60 * 1000);

  it('cold follow-up checks out an existing remote working branch', async () => {
    await withPreparedWorker({ branchName: 'pi/existing' }, async ({ config, persistence, manager, workerContainerId, agent, fixture }) => {
      const updated = updateAgentGitMetadataOrThrow(persistence, agent, {
        resolvedStartingRef: 'main',
        baseCommit: fixture.mainCommit,
      });
      const run = persistence.repositories.runs.create({ agentId: updated.id, promptText: 'Follow up remote branch' });
      const preparer = createWorkspacePreparer({ config, repositories: persistence.repositories, workerManager: manager });

      const prepared = await preparer.prepareColdFollowUp({ agent: updated, run, workerContainerId });
      expect(prepared.checkedOutRemoteBranch).toBe(true);
      expect(prepared.checkoutCommit).toBe(fixture.existingBranchCommit);

      const probe = await manager.exec(workerContainerId, [
        'bash',
        '-lc',
        `git -C ${WORKER_REPO_PATH} branch --show-current && git -C ${WORKER_REPO_PATH} rev-parse HEAD`,
      ]);
      expect(probe.exitCode).toBe(0);
      expect(probe.stdout.trim().split('\n')).toEqual(['pi/existing', fixture.existingBranchCommit]);
    });
  }, 11 * 60 * 1000);

  it('cold follow-up recreates a local branch from stored base commit when no remote branch exists', async () => {
    await withPreparedWorker({ branchName: 'pi/missing' }, async ({ config, persistence, manager, workerContainerId, agent, fixture }) => {
      const updated = updateAgentGitMetadataOrThrow(persistence, agent, {
        resolvedStartingRef: 'main',
        baseCommit: fixture.mainCommit,
      });
      const run = persistence.repositories.runs.create({ agentId: updated.id, promptText: 'Follow up missing branch' });
      const preparer = createWorkspacePreparer({ config, repositories: persistence.repositories, workerManager: manager });

      const prepared = await preparer.prepareColdFollowUp({ agent: updated, run, workerContainerId });
      expect(prepared.checkedOutRemoteBranch).toBe(false);
      expect(prepared.checkoutCommit).toBe(fixture.mainCommit);

      const probe = await manager.exec(workerContainerId, [
        'bash',
        '-lc',
        `git -C ${WORKER_REPO_PATH} branch --show-current && git -C ${WORKER_REPO_PATH} rev-parse HEAD`,
      ]);
      expect(probe.exitCode).toBe(0);
      expect(probe.stdout.trim().split('\n')).toEqual(['pi/missing', fixture.mainCommit]);
    });
  }, 11 * 60 * 1000);
});

interface FixtureRepo {
  readonly mainCommit: string;
  readonly existingBranchCommit: string;
}

async function withPreparedWorker(
  agentOverrides: { readonly startingRef?: string; readonly branchName?: string },
  fn: (context: {
    readonly dataDir: string;
    readonly config: AppConfig;
    readonly persistence: InitializedPersistence;
    readonly manager: DockerWorkerManager;
    readonly workerContainerId: string;
    readonly agent: AgentRecord;
    readonly fixture: FixtureRepo;
  }) => Promise<void>,
): Promise<void> {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-cloud-workspaces-docker-'));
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
    startingRef: agentOverrides.startingRef,
    branchName: agentOverrides.branchName,
    branchIsExplicit: agentOverrides.branchName !== undefined,
    model: 'test-model',
    workerImage: testWorkerImage,
  });
  const fixture = await createFixtureRepoInAgentControlDir(dataDir, agent.id);
  let workerContainerId: string | undefined;

  try {
    const worker = await manager.createIdleWorker(agent);
    workerContainerId = worker.dockerContainerId;
    await configureFixtureRewrite(manager, workerContainerId);
    await fn({ dataDir, config, persistence, manager, workerContainerId, agent, fixture });
  } finally {
    await manager.removeWorkerForAgent(agent.id).catch(() => undefined);
    if (workerContainerId !== undefined) {
      await manager.removeContainer(workerContainerId).catch(() => undefined);
    }
    persistence.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
}

async function createFixtureRepoInAgentControlDir(dataDir: string, agentId: string): Promise<FixtureRepo> {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-cloud-git-fixture-'));
  const source = path.join(tempRoot, 'source');
  const bare = path.join(agentDataPaths(dataDir, agentId).control, 'fixtures', 'repo.git');

  try {
    await fs.mkdir(path.dirname(bare), { recursive: true });
    await git(['init', source]);
    await git(['config', 'user.name', 'Test User'], source);
    await git(['config', 'user.email', 'test@example.com'], source);
    await git(['checkout', '-b', 'main'], source);
    await fs.writeFile(path.join(source, 'README.md'), 'hello from main\n');
    await git(['add', 'README.md'], source);
    await git(['commit', '-m', 'initial commit'], source);
    const mainCommit = await gitStdout(['rev-parse', 'HEAD'], source);

    await git(['checkout', '-b', 'pi/existing'], source);
    await fs.writeFile(path.join(source, 'existing.txt'), 'existing branch\n');
    await git(['add', 'existing.txt'], source);
    await git(['commit', '-m', 'existing branch commit'], source);
    const existingBranchCommit = await gitStdout(['rev-parse', 'HEAD'], source);
    await git(['checkout', 'main'], source);

    await git(['clone', '--bare', source, bare]);
    await git(['symbolic-ref', 'HEAD', 'refs/heads/main'], bare);
    return { mainCommit, existingBranchCommit };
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

async function gitStdout(args: readonly string[], cwd?: string): Promise<string> {
  const { stdout } = await execFileAsync('git', [...args], { cwd });
  return stdout.trim();
}

function updateAgentGitMetadataOrThrow(
  persistence: InitializedPersistence,
  agent: AgentRecord,
  input: { readonly resolvedStartingRef: string; readonly baseCommit: string },
): AgentRecord {
  const updated = persistence.repositories.agents.updateGitMetadata(agent.id, input);
  if (updated === undefined) {
    throw new Error('Agent disappeared');
  }

  return updated;
}
