import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { loadConfig, type AppConfig } from '../../src/config/index.js';
import { parseGitHubRepoUrl } from '../../src/git/index.js';
import { createLogger } from '../../src/logging/index.js';
import { createRunProcessorOrchestrator } from '../../src/orchestration/index.js';
import { agentDataPaths, initializePersistence, type AgentRecord, type PersistenceRepositories, type RunRecord } from '../../src/persistence/index.js';
import {
  BoundedTailBuffer,
  type PiRpcClient,
  type PiRpcCommand,
  type PiRpcExitResult,
  type PiRpcProcessManager,
  type PiRpcResponse,
  type PiRpcState,
  type PiRpcSwitchSessionResult,
  type StartPiRpcProcessInput,
  type StartedPiRpcProcess,
} from '../../src/pi-rpc/index.js';
import {
  WORKER_SESSION_MOUNT_PATH,
  type DockerWorkerManager,
  type WorkerAttachedExecProcess,
  type WorkerExecResult,
  type WorkerImageCompatibility,
  type WorkerProbeResult,
} from '../../src/workers/index.js';
import { writeRunControlFiles, type PrepareColdRunInput, type PreparedWorkspace, type WorkspacePreparer } from '../../src/workspaces/index.js';

describe('Run processor orchestrator', () => {
  it('processes a first Run, persists lifecycle metadata, and emits terminal events once', async () => {
    await withTempPersistence(async ({ dataDir, repositories }) => {
      const config = testConfig(dataDir);
      const logger = createLogger({ level: 'silent' });
      const workerManager = new FakeWorkerManager(repositories);
      const workspacePreparer = new FakeWorkspacePreparer(config, repositories);
      const piRpcProcessManager = new FakePiRpcProcessManager(config);
      const orchestrator = createRunProcessorOrchestrator({
        config,
        repositories,
        workerManager,
        workspacePreparer,
        piRpcProcessManager,
        logger,
        lifecyclePollIntervalMs: 5,
        terminalArtifactWaitMs: 100,
      });

      const agent = createAgent(repositories, { resourceLimits: { containerIdleTtlSeconds: 60, runTimeoutSeconds: 60 } });
      const run = repositories.runs.create({ agentId: agent.id, promptText: 'Implement the thing' });

      orchestrator.startRun(run.id);
      const terminalRun = await waitForTerminalRun(repositories, run.id);
      orchestrator.close();

      expect(terminalRun.status).toBe('FINISHED');
      expect(terminalRun.result).toMatchObject({ status: 'FINISHED', commitSha: 'commit-sha', noChanges: false });
      expect(terminalRun.finalAssistantText).toBe('Implemented the thing.');
      expect(repositories.agents.getById(agent.id)).toMatchObject({
        branchName: 'pi/generated-branch',
        branchIsExplicit: false,
        activeSessionPath: 'session.jsonl',
      });
      expect(repositories.workerContainers.getForAgent(agent.id)).toMatchObject({ state: 'idle', idleSince: expect.any(String) });

      const events = repositories.runEvents.listForRun(run.id);
      expect(events.map((event) => event.eventName)).toContain('assistant');
      expect(events.map((event) => event.eventName)).toContain('tool_call');
      const toolCall = events.find((event) => event.eventName === 'tool_call')?.data as Record<string, unknown> | undefined;
      expect(toolCall).toEqual({ id: 'call-1', name: 'bash', status: 'started', input: { command: 'echo hi' } });
      expect(toolCall).not.toHaveProperty('toolCallId');
      expect(toolCall).not.toHaveProperty('type');
      expect(events.filter((event) => event.eventName === 'result')).toHaveLength(1);
      const doneEvents = events.filter((event) => event.eventName === 'done');
      expect(doneEvents).toHaveLength(1);
      expect(doneEvents[0]?.data).toEqual({ runId: run.id, status: 'FINISHED' });
    });
  });

  it('falls back to Pi RPC get_last_assistant_text when no assistant deltas were streamed', async () => {
    await withTempPersistence(async ({ dataDir, repositories }) => {
      const config = testConfig(dataDir);
      const logger = createLogger({ level: 'silent' });
      const workerManager = new FakeWorkerManager(repositories);
      const piRpcProcessManager = new FakePiRpcProcessManager(config, {
        emitAssistantEvents: false,
        lastAssistantText: 'Final text from Pi RPC.',
      });
      const orchestrator = createRunProcessorOrchestrator({
        config,
        repositories,
        workerManager,
        workspacePreparer: new FakeWorkspacePreparer(config, repositories),
        piRpcProcessManager,
        logger,
        lifecyclePollIntervalMs: 5,
        terminalArtifactWaitMs: 100,
      });

      const agent = createAgent(repositories, { resourceLimits: { containerIdleTtlSeconds: 0, runTimeoutSeconds: 60 } });
      const run = repositories.runs.create({ agentId: agent.id, promptText: 'Reply briefly' });

      orchestrator.startRun(run.id);
      const terminalRun = await waitForTerminalRun(repositories, run.id);
      orchestrator.close();

      expect(piRpcProcessManager.clients[0]?.getLastAssistantTextCalls).toBe(1);
      expect(terminalRun.finalAssistantText).toBe('Final text from Pi RPC.');
      expect(terminalRun.result).toMatchObject({ finalAssistantText: 'Final text from Pi RPC.' });
    });
  });

  it('reuses a hot worker and Pi session for follow-up Runs and writes coldStart=false controls', async () => {
    await withTempPersistence(async ({ dataDir, repositories }) => {
      const config = testConfig(dataDir);
      const logger = createLogger({ level: 'silent' });
      const workerManager = new FakeWorkerManager(repositories);
      const workspacePreparer = new FakeWorkspacePreparer(config, repositories);
      const piRpcProcessManager = new FakePiRpcProcessManager(config);
      const orchestrator = createRunProcessorOrchestrator({
        config,
        repositories,
        workerManager,
        workspacePreparer,
        piRpcProcessManager,
        logger,
        lifecyclePollIntervalMs: 5,
        terminalArtifactWaitMs: 100,
      });

      const agent = createAgent(repositories, { resourceLimits: { containerIdleTtlSeconds: 60, runTimeoutSeconds: 60 } });
      const firstRun = repositories.runs.create({ agentId: agent.id, promptText: 'First prompt' });
      orchestrator.startRun(firstRun.id);
      await waitForTerminalRun(repositories, firstRun.id);

      const followUpRun = repositories.runs.create({ agentId: agent.id, promptText: 'Follow up prompt' });
      orchestrator.startRun(followUpRun.id);
      await waitForTerminalRun(repositories, followUpRun.id);
      orchestrator.close();

      expect(workerManager.createdContainerIds).toEqual(['container-1']);
      expect(piRpcProcessManager.starts).toHaveLength(1);
      expect(workspacePreparer.coldFollowUpCalls).toBe(0);
      expect(piRpcProcessManager.clients[0]?.promptCount).toBe(2);

      const current = JSON.parse(await fs.readFile(agentDataPaths(dataDir, agent.id).control + '/current.json', 'utf8')) as Record<string, unknown>;
      const followUpSetup = JSON.parse(
        await fs.readFile(path.join(agentDataPaths(dataDir, agent.id).controlRuns, followUpRun.id, 'setup.json'), 'utf8'),
      ) as Record<string, unknown>;
      expect(current).toMatchObject({ runId: followUpRun.id, coldStart: false });
      expect(followUpSetup).toMatchObject({ runId: followUpRun.id, skipped: true, reason: 'hot_worker_reuse' });

      const followUpEvents = repositories.runEvents.listForRun(followUpRun.id);
      expect(followUpEvents.map((event) => event.eventName)).toContain('assistant');
      expect(repositories.runEvents.listForRun(firstRun.id).filter((event) => event.eventName === 'assistant')).toHaveLength(1);
      const statusPhases = followUpEvents
        .filter((event) => event.eventName === 'status')
        .map((event) => (event.data as { readonly phase?: string }).phase);
      expect(statusPhases).toContain('hot_resume');
      expect(statusPhases.every((phase) => phase === undefined || typeof phase === 'string')).toBe(true);
    });
  });

  it('cold-resumes follow-up Runs with a fresh worker and persisted Pi session when no hot worker remains', async () => {
    await withTempPersistence(async ({ dataDir, repositories }) => {
      const config = testConfig(dataDir);
      const logger = createLogger({ level: 'silent' });
      const workerManager = new FakeWorkerManager(repositories);
      const workspacePreparer = new FakeWorkspacePreparer(config, repositories);
      const piRpcProcessManager = new FakePiRpcProcessManager(config);
      const orchestrator = createRunProcessorOrchestrator({
        config,
        repositories,
        workerManager,
        workspacePreparer,
        piRpcProcessManager,
        logger,
        lifecyclePollIntervalMs: 5,
        terminalArtifactWaitMs: 100,
      });

      const agent = createAgent(repositories, { resourceLimits: { containerIdleTtlSeconds: 0, runTimeoutSeconds: 60 } });
      const firstRun = repositories.runs.create({ agentId: agent.id, promptText: 'First prompt' });
      orchestrator.startRun(firstRun.id);
      await waitForTerminalRun(repositories, firstRun.id);

      const followUpRun = repositories.runs.create({ agentId: agent.id, promptText: 'Cold follow up' });
      orchestrator.startRun(followUpRun.id);
      await waitForTerminalRun(repositories, followUpRun.id);
      orchestrator.close();

      expect(workerManager.createdContainerIds).toEqual(['container-1', 'container-2']);
      expect(workspacePreparer.coldFollowUpCalls).toBe(1);
      expect(workspacePreparer.followUpAgents[0]).toMatchObject({ branchName: 'pi/generated-branch', activeSessionPath: 'session.jsonl' });
      expect(piRpcProcessManager.starts).toHaveLength(2);
      expect(piRpcProcessManager.starts[1]?.resumeFromActiveSession).toBe(true);
    });
  });

  it('removes idle hot workers after the idle TTL expires', async () => {
    await withTempPersistence(async ({ dataDir, repositories }) => {
      const config = testConfig(dataDir);
      const logger = createLogger({ level: 'silent' });
      const workerManager = new FakeWorkerManager(repositories);
      const orchestrator = createRunProcessorOrchestrator({
        config,
        repositories,
        workerManager,
        workspacePreparer: new FakeWorkspacePreparer(config, repositories),
        piRpcProcessManager: new FakePiRpcProcessManager(config),
        logger,
        lifecyclePollIntervalMs: 5,
        terminalArtifactWaitMs: 100,
        idleSweepIntervalMs: 5,
      });

      const agent = createAgent(repositories, { resourceLimits: { containerIdleTtlSeconds: 60, runTimeoutSeconds: 60 } });
      const run = repositories.runs.create({ agentId: agent.id, promptText: 'Retain briefly' });
      orchestrator.startRun(run.id);
      await waitForTerminalRun(repositories, run.id);

      const retained = repositories.workerContainers.getForAgent(agent.id);
      expect(retained).toBeDefined();
      repositories.workerContainers.upsert({
        agentId: agent.id,
        dockerContainerId: retained?.dockerContainerId ?? 'container-1',
        image: retained?.image ?? agent.workerImage,
        state: 'idle',
        lastSeenAt: retained?.lastSeenAt,
        idleSince: '2000-01-01T00:00:00.000Z',
        probe: retained?.probe,
      });

      await waitFor(() => repositories.workerContainers.getForAgent(agent.id) === undefined);
      orchestrator.close();

      expect(workerManager.removedAgentIds).toContain(agent.id);
    });
  });

  it('stores first no-change branch lineage from finalization so cold follow-up can recreate the branch', async () => {
    await withTempPersistence(async ({ dataDir, repositories }) => {
      const config = testConfig(dataDir);
      const logger = createLogger({ level: 'silent' });
      const workerManager = new FakeWorkerManager(repositories);
      const workspacePreparer = new FakeWorkspacePreparer(config, repositories);
      const piRpcProcessManager = new FakePiRpcProcessManager(config, {
        noChanges: true,
        branchName: 'pi/no-change-lineage',
        writeBranchFile: false,
      });
      const orchestrator = createRunProcessorOrchestrator({
        config,
        repositories,
        workerManager,
        workspacePreparer,
        piRpcProcessManager,
        logger,
        lifecyclePollIntervalMs: 5,
        terminalArtifactWaitMs: 100,
      });

      const agent = createAgent(repositories, { resourceLimits: { containerIdleTtlSeconds: 0, runTimeoutSeconds: 60 } });
      const firstRun = repositories.runs.create({ agentId: agent.id, promptText: 'Make no changes' });
      orchestrator.startRun(firstRun.id);
      const terminal = await waitForTerminalRun(repositories, firstRun.id);
      expect(terminal.result).toMatchObject({ noChanges: true });
      expect(terminal.result).not.toHaveProperty('commitSha');
      expect(repositories.agents.getById(agent.id)).toMatchObject({ branchName: 'pi/no-change-lineage', baseCommit: 'base-sha' });

      const followUpRun = repositories.runs.create({ agentId: agent.id, promptText: 'Now change something' });
      orchestrator.startRun(followUpRun.id);
      await waitForTerminalRun(repositories, followUpRun.id);
      orchestrator.close();

      expect(workspacePreparer.coldFollowUpCalls).toBe(1);
      expect(workspacePreparer.followUpAgents[0]).toMatchObject({ branchName: 'pi/no-change-lineage', baseCommit: 'base-sha' });
    });
  });

  it('hard-delete discard closes hot clients and removes retained workers best-effort', async () => {
    await withTempPersistence(async ({ dataDir, repositories }) => {
      const config = testConfig(dataDir);
      const logger = createLogger({ level: 'silent' });
      const workerManager = new FakeWorkerManager(repositories);
      const piRpcProcessManager = new FakePiRpcProcessManager(config);
      const orchestrator = createRunProcessorOrchestrator({
        config,
        repositories,
        workerManager,
        workspacePreparer: new FakeWorkspacePreparer(config, repositories),
        piRpcProcessManager,
        logger,
        lifecyclePollIntervalMs: 5,
        terminalArtifactWaitMs: 100,
      });

      const agent = createAgent(repositories, { resourceLimits: { containerIdleTtlSeconds: 60, runTimeoutSeconds: 60 } });
      const run = repositories.runs.create({ agentId: agent.id, promptText: 'Retain then delete' });
      orchestrator.startRun(run.id);
      await waitForTerminalRun(repositories, run.id);

      orchestrator.discardAgentRuns(agent.id);
      await waitFor(() => repositories.workerContainers.getForAgent(agent.id) === undefined);
      orchestrator.close();

      expect(workerManager.removedAgentIds).toContain(agent.id);
      expect(piRpcProcessManager.clients[0]?.closed).toBe(true);
    });
  });

  it('cancels active Runs before finalization by writing a stop signal and removing the worker', async () => {
    await withTempPersistence(async ({ dataDir, repositories }) => {
      const config = testConfig(dataDir);
      const logger = createLogger({ level: 'silent' });
      const workerManager = new FakeWorkerManager(repositories);
      const orchestrator = createRunProcessorOrchestrator({
        config,
        repositories,
        workerManager,
        workspacePreparer: new FakeWorkspacePreparer(config, repositories),
        piRpcProcessManager: new FakePiRpcProcessManager(config, { promptMode: 'never_complete' }),
        logger,
        lifecyclePollIntervalMs: 5,
        terminalArtifactWaitMs: 100,
      });

      const agent = createAgent(repositories, { resourceLimits: { containerIdleTtlSeconds: 60, runTimeoutSeconds: 60 } });
      const run = repositories.runs.create({ agentId: agent.id, promptText: 'Cancel before finalization' });
      orchestrator.startRun(run.id);
      await waitForEventPhase(repositories, run.id, 'agent');

      const result = orchestrator.cancelRun(run.id);
      expect(result.kind).toBe('cancelled');
      await waitForTerminalRun(repositories, run.id);
      await waitFor(() => repositories.workerContainers.getForAgent(agent.id) === undefined);
      orchestrator.close();

      const terminal = repositories.runs.getById(run.id);
      expect(terminal).toMatchObject({ status: 'CANCELLED', statusReason: 'user_cancelled' });
      expect(repositories.runEvents.listForRun(run.id).find((event) => event.eventName === 'done')?.data).toEqual({
        runId: run.id,
        status: 'CANCELLED',
      });
      const stop = JSON.parse(await fs.readFile(path.join(agentDataPaths(dataDir, agent.id).controlRuns, run.id, 'stop.json'), 'utf8')) as Record<string, unknown>;
      expect(stop).toMatchObject({ runId: run.id, reason: 'cancelled' });
      expect(workerManager.removedAgentIds).toContain(agent.id);
    });
  });

  it('rejects cancellation after Git finalization has started', async () => {
    await withTempPersistence(async ({ dataDir, repositories }) => {
      const config = testConfig(dataDir);
      const logger = createLogger({ level: 'silent' });
      const workerManager = new FakeWorkerManager(repositories);
      const orchestrator = createRunProcessorOrchestrator({
        config,
        repositories,
        workerManager,
        workspacePreparer: new FakeWorkspacePreparer(config, repositories),
        piRpcProcessManager: new FakePiRpcProcessManager(config, { promptMode: 'finalization_delayed', finalizationDelayMs: 75 }),
        logger,
        lifecyclePollIntervalMs: 5,
        terminalArtifactWaitMs: 100,
      });

      const agent = createAgent(repositories, { resourceLimits: { containerIdleTtlSeconds: 0, runTimeoutSeconds: 60 } });
      const run = repositories.runs.create({ agentId: agent.id, promptText: 'Cancel during finalization' });
      orchestrator.startRun(run.id);
      await waitForEventPhase(repositories, run.id, 'git_finalization');

      const result = orchestrator.cancelRun(run.id);
      expect(result).toMatchObject({ kind: 'not_cancellable', reason: 'git_finalization' });
      const terminal = await waitForTerminalRun(repositories, run.id);
      orchestrator.close();

      expect(terminal.status).toBe('FINISHED');
    });
  });

  it('times out before finalization as ERROR(run_timeout), writes stop.json, and removes the worker', async () => {
    await withTempPersistence(async ({ dataDir, repositories }) => {
      const config = testConfig(dataDir, { PI_CLOUD_RUN_TIMEOUT_SECONDS: '1' });
      const logger = createLogger({ level: 'silent' });
      const workerManager = new FakeWorkerManager(repositories);
      const orchestrator = createRunProcessorOrchestrator({
        config,
        repositories,
        workerManager,
        workspacePreparer: new FakeWorkspacePreparer(config, repositories),
        piRpcProcessManager: new FakePiRpcProcessManager(config, { promptMode: 'never_complete' }),
        logger,
        lifecyclePollIntervalMs: 5,
        terminalArtifactWaitMs: 100,
      });

      const agent = createAgent(repositories, { resourceLimits: { containerIdleTtlSeconds: 60, runTimeoutSeconds: 1 } });
      const run = repositories.runs.create({ agentId: agent.id, promptText: 'Timeout before finalization' });
      orchestrator.startRun(run.id);

      const terminal = await waitForTerminalRun(repositories, run.id);
      await waitFor(() => repositories.workerContainers.getForAgent(agent.id) === undefined);
      orchestrator.close();

      expect(terminal).toMatchObject({ status: 'ERROR', statusReason: 'run_timeout' });
      expect(terminal.result).toMatchObject({ status: 'ERROR', statusReason: 'run_timeout' });
      expect(repositories.runEvents.listForRun(run.id).find((event) => event.eventName === 'done')?.data).toEqual({
        runId: run.id,
        status: 'ERROR',
      });
      const stop = JSON.parse(await fs.readFile(path.join(agentDataPaths(dataDir, agent.id).controlRuns, run.id, 'stop.json'), 'utf8')) as Record<string, unknown>;
      expect(stop).toMatchObject({ runId: run.id, reason: 'timeout' });
      expect(workerManager.removedAgentIds).toContain(agent.id);
    });
  });

  it('allows timeout grace during finalization and reports captured metadata as ERROR(run_timeout)', async () => {
    await withTempPersistence(async ({ dataDir, repositories }) => {
      const config = testConfig(dataDir, { PI_CLOUD_RUN_TIMEOUT_SECONDS: '1' });
      const logger = createLogger({ level: 'silent' });
      const workerManager = new FakeWorkerManager(repositories);
      const orchestrator = createRunProcessorOrchestrator({
        config,
        repositories,
        workerManager,
        workspacePreparer: new FakeWorkspacePreparer(config, repositories),
        piRpcProcessManager: new FakePiRpcProcessManager(config, { promptMode: 'finalization_delayed', finalizationDelayMs: 1_100 }),
        logger,
        lifecyclePollIntervalMs: 5,
        terminalArtifactWaitMs: 100,
        finalizationTimeoutGraceMs: 1_000,
      });

      const agent = createAgent(repositories, { resourceLimits: { containerIdleTtlSeconds: 60, runTimeoutSeconds: 1 } });
      const run = repositories.runs.create({ agentId: agent.id, promptText: 'Timeout during finalization' });
      orchestrator.startRun(run.id);

      const terminal = await waitForTerminalRun(repositories, run.id);
      orchestrator.close();

      expect(terminal).toMatchObject({ status: 'ERROR', statusReason: 'run_timeout' });
      expect(terminal.result).toMatchObject({ status: 'ERROR', statusReason: 'run_timeout', commitSha: 'commit-sha', pushed: true });
      expect(terminal.finalization).toMatchObject({ commitSha: 'commit-sha', pushed: true });
    });
  });
});

interface FakeLifecycleOptions {
  readonly branchName: string;
  readonly baseCommit: string;
  readonly commitSha: string;
  readonly noChanges: boolean;
  readonly writeBranchFile: boolean;
  readonly promptMode: 'complete' | 'never_complete' | 'finalization_delayed';
  readonly finalizationDelayMs: number;
  readonly emitAssistantEvents: boolean;
  readonly lastAssistantText?: string;
}

const DEFAULT_LIFECYCLE_OPTIONS: FakeLifecycleOptions = {
  branchName: 'pi/generated-branch',
  baseCommit: 'base-sha',
  commitSha: 'commit-sha',
  noChanges: false,
  writeBranchFile: true,
  promptMode: 'complete',
  finalizationDelayMs: 0,
  emitAssistantEvents: true,
  lastAssistantText: 'Implemented the thing.',
};

class FakeWorkspacePreparer implements WorkspacePreparer {
  coldFirstCalls = 0;
  coldFollowUpCalls = 0;
  readonly followUpAgents: AgentRecord[] = [];

  constructor(
    private readonly config: AppConfig,
    private readonly repositories: PersistenceRepositories,
  ) {}

  async prepareColdFirstRun(input: PrepareColdRunInput): Promise<PreparedWorkspace> {
    this.coldFirstCalls += 1;
    const baseCommit = 'base-sha';
    const resolvedStartingRef = input.agent.startingRef ?? 'main';
    const updatedAgent = this.repositories.agents.updateGitMetadata(input.agent.id, {
      resolvedStartingRef,
      baseCommit,
    });
    if (updatedAgent === undefined) {
      throw new Error('agent disappeared');
    }

    const controlFiles = await writeRunControlFiles({
      dataDir: this.config.dataDir,
      agent: updatedAgent,
      run: input.run,
      coldStart: true,
      deadlineAt: input.deadlineAt ?? new Date(Date.now() + 60_000),
      resolvedStartingRef,
      baseCommit,
    });

    return {
      agent: updatedAgent,
      run: input.run,
      repo: parseGitHubRepoUrl(updatedAgent.repoUrl),
      resolvedStartingRef,
      baseCommit,
      checkoutCommit: baseCommit,
      coldStart: true,
      followUp: false,
      gitAuthTokenSource: 'none',
      controlFiles,
    };
  }

  async prepareColdFollowUp(input: PrepareColdRunInput): Promise<PreparedWorkspace> {
    this.coldFollowUpCalls += 1;
    this.followUpAgents.push(input.agent);
    const resolvedStartingRef = input.agent.resolvedStartingRef ?? input.agent.startingRef ?? 'main';
    const baseCommit = input.agent.baseCommit ?? 'base-sha';
    const controlFiles = await writeRunControlFiles({
      dataDir: this.config.dataDir,
      agent: input.agent,
      run: input.run,
      coldStart: true,
      deadlineAt: input.deadlineAt ?? new Date(Date.now() + 60_000),
      resolvedStartingRef,
      baseCommit,
      branchName: input.agent.branchName,
    });

    return {
      agent: input.agent,
      run: input.run,
      repo: parseGitHubRepoUrl(input.agent.repoUrl),
      resolvedStartingRef,
      baseCommit,
      checkoutCommit: baseCommit,
      branchName: input.agent.branchName,
      coldStart: true,
      followUp: true,
      checkedOutRemoteBranch: input.agent.branchName !== 'pi/no-change-lineage',
      gitAuthTokenSource: 'none',
      controlFiles,
    };
  }
}

class FakePiRpcProcessManager implements PiRpcProcessManager {
  readonly starts: StartPiRpcProcessInput[] = [];
  readonly clients: FakePiRpcClient[] = [];
  private readonly lifecycleOptions: FakeLifecycleOptions;

  constructor(
    private readonly config: AppConfig,
    lifecycleOptions: Partial<FakeLifecycleOptions> = {},
  ) {
    this.lifecycleOptions = { ...DEFAULT_LIFECYCLE_OPTIONS, ...lifecycleOptions };
  }

  async startPiRpcProcess(input: StartPiRpcProcessInput): Promise<StartedPiRpcProcess> {
    this.starts.push(input);
    const client = new FakePiRpcClient(this.config, input.agent.id, input.onEvent, this.lifecycleOptions);
    if (input.resumeFromActiveSession === true) {
      client.switchSessionCalls += 1;
    }
    this.clients.push(client);

    return {
      client,
      bootId: 'boot-test',
      handshake: { bootId: 'boot-test', protocolVersion: 1, cwd: '/workspace/repo' },
      environment: {
        env: {},
        redactedEnv: {},
        gitAuthTokenSource: 'none',
        redact: (value: string) => value,
      },
    };
  }
}

class FakePiRpcClient implements PiRpcClient {
  readonly bootId = 'boot-test';
  readonly stderr = new BoundedTailBuffer(1024);
  closed = false;
  promptCount = 0;
  switchSessionCalls = 0;
  getLastAssistantTextCalls = 0;
  private rejectPendingPrompt: ((error: Error) => void) | undefined;

  constructor(
    private readonly config: AppConfig,
    private readonly agentId: string,
    private readonly onEvent: ((event: Record<string, unknown>) => void) | undefined,
    private readonly lifecycleOptions: FakeLifecycleOptions,
  ) {}

  async sendCommand<TData = unknown>(command: PiRpcCommand): Promise<PiRpcResponse<TData>> {
    return { type: 'response', command: command.type, success: true, data: {} as TData };
  }

  async sendPrompt(): Promise<void> {
    if (this.closed) {
      throw new Error('client closed');
    }

    this.promptCount += 1;
    if (this.lifecycleOptions.emitAssistantEvents) {
      this.onEvent?.({
        type: 'message_update',
        message: { role: 'assistant' },
        assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Implemented the thing.' },
      });
    }
    this.onEvent?.({ type: 'tool_execution_start', toolCallId: 'call-1', toolName: 'bash', args: { command: 'echo hi' } });

    if (this.lifecycleOptions.promptMode === 'never_complete') {
      await new Promise<void>((_resolve, reject) => {
        this.rejectPendingPrompt = reject;
      });
      return;
    }

    if (this.lifecycleOptions.promptMode === 'finalization_delayed') {
      await writeLifecycleEvent(this.config.dataDir, this.agentId, 'git_finalization', 'starting Git finalization');
      await delay(this.lifecycleOptions.finalizationDelayMs);
      if (this.closed) {
        throw new Error('client closed');
      }
    }

    await writeLifecycleOutputs(this.config.dataDir, this.agentId, this.lifecycleOptions);
  }

  async getState(): Promise<PiRpcState> {
    return {
      sessionFile: `${WORKER_SESSION_MOUNT_PATH}/session.jsonl`,
    };
  }

  async getLastAssistantText(): Promise<string | undefined> {
    this.getLastAssistantTextCalls += 1;
    return this.lifecycleOptions.lastAssistantText;
  }

  async switchSession(): Promise<PiRpcSwitchSessionResult> {
    this.switchSessionCalls += 1;
    return {};
  }

  async abort(): Promise<void> {
    this.closed = true;
    this.rejectPendingPrompt?.(new Error('prompt aborted'));
    this.rejectPendingPrompt = undefined;
  }

  async healthCheck(): Promise<PiRpcState> {
    if (this.closed) {
      throw new Error('client closed');
    }
    return this.getState();
  }

  async waitForExit(): Promise<PiRpcExitResult> {
    return { exitCode: 0, running: false, stderr: '', stderrTruncated: false };
  }

  close(): void {
    this.closed = true;
    this.rejectPendingPrompt?.(new Error('client closed'));
    this.rejectPendingPrompt = undefined;
  }
}

class FakeWorkerManager implements DockerWorkerManager {
  readonly createdContainerIds: string[] = [];
  readonly removedAgentIds: string[] = [];
  readonly removedContainerIds: string[] = [];

  constructor(private readonly repositories: PersistenceRepositories) {}

  async createIdleWorker(agent: AgentRecord) {
    this.repositories.workerContainers.deleteForAgent(agent.id);
    const dockerContainerId = `container-${this.createdContainerIds.length + 1}`;
    this.createdContainerIds.push(dockerContainerId);
    return this.repositories.workerContainers.upsert({
      agentId: agent.id,
      dockerContainerId,
      image: agent.workerImage,
      state: 'running',
      lastSeenAt: new Date().toISOString(),
      probe: { compatible: true },
    });
  }

  async exec(): Promise<WorkerExecResult> {
    throw new Error('not used');
  }

  async startAttachedExec(): Promise<WorkerAttachedExecProcess> {
    throw new Error('not used');
  }

  async probeImage(image: string): Promise<WorkerImageCompatibility> {
    return { image, compatible: true, labels: {}, issues: [] };
  }

  async probeContainer(containerId: string): Promise<WorkerProbeResult> {
    if (this.removedContainerIds.includes(containerId)) {
      return { compatible: false, checks: [{ name: 'container_running', ok: false }] };
    }

    return { compatible: true, checks: [{ name: 'container_running', ok: true }] };
  }

  async removeWorkerForAgent(agentId: string): Promise<boolean> {
    const existing = this.repositories.workerContainers.getForAgent(agentId);
    if (existing !== undefined) {
      this.removedContainerIds.push(existing.dockerContainerId);
    }
    this.removedAgentIds.push(agentId);
    this.repositories.workerContainers.deleteForAgent(agentId);
    return true;
  }

  async removeContainer(containerId: string): Promise<boolean> {
    this.removedContainerIds.push(containerId);
    for (const worker of this.repositories.workerContainers.list()) {
      if (worker.dockerContainerId === containerId) {
        this.repositories.workerContainers.deleteForAgent(worker.agentId);
      }
    }
    return true;
  }

  async reconcileLabeledContainers() {
    return { discovered: 0, removed: 0, failed: 0 };
  }
}

async function writeLifecycleEvent(dataDir: string, agentId: string, phase: string, message: string): Promise<void> {
  const paths = agentDataPaths(dataDir, agentId);
  const current = JSON.parse(await fs.readFile(path.join(paths.control, 'current.json'), 'utf8')) as { readonly runId: string };
  const runDirectory = path.join(paths.controlRuns, current.runId);
  await fs.appendFile(path.join(runDirectory, 'events.jsonl'), `${JSON.stringify({ runId: current.runId, phase, level: 'info', message })}\n`);
}

async function writeLifecycleOutputs(dataDir: string, agentId: string, options: FakeLifecycleOptions): Promise<void> {
  const paths = agentDataPaths(dataDir, agentId);
  const current = JSON.parse(await fs.readFile(path.join(paths.control, 'current.json'), 'utf8')) as {
    readonly runId: string;
    readonly coldStart: boolean;
    readonly branchName?: string;
    readonly baseCommit?: string;
    readonly repo?: { readonly startingRef?: string };
  };
  const runDirectory = path.join(paths.controlRuns, current.runId);
  const branchName = current.branchName ?? options.branchName;
  const baseCommit = current.baseCommit ?? options.baseCommit;

  await fs.appendFile(
    path.join(runDirectory, 'events.jsonl'),
    `${JSON.stringify({ runId: current.runId, phase: 'branch_preparation', level: 'info', message: 'working branch prepared' })}\n`,
  );

  if (options.writeBranchFile) {
    await fs.writeFile(
      path.join(runDirectory, 'branch.json'),
      `${JSON.stringify({
        runId: current.runId,
        branchName,
        explicit: false,
        generated: true,
        baseCommit,
        startingRef: current.repo?.startingRef ?? 'main',
        headCommit: baseCommit,
      })}\n`,
    );
  }

  await fs.writeFile(
    path.join(runDirectory, 'setup.json'),
    `${JSON.stringify(
      current.coldStart
        ? { runId: current.runId, skipped: true, reason: 'no_setup_command' }
        : { runId: current.runId, skipped: true, reason: 'hot_worker_reuse' },
    )}\n`,
  );
  await fs.writeFile(
    path.join(runDirectory, 'finalization.json'),
    `${JSON.stringify({
      runId: current.runId,
      branchName,
      success: true,
      noChanges: options.noChanges,
      baseCommit,
      headCommit: options.noChanges ? baseCommit : options.commitSha,
      ...(options.noChanges ? {} : { commitSha: options.commitSha }),
      pushed: !options.noChanges,
      remote: `origin/${branchName}`,
    })}\n`,
  );
}

function testConfig(dataDir: string, overrides: Record<string, string | undefined> = {}): AppConfig {
  return loadConfig({
    PI_CLOUD_API_TOKEN: 'dev-api-token-123',
    PI_CLOUD_ENCRYPTION_KEY: 'x'.repeat(32),
    PI_CLOUD_DATA_DIR: dataDir,
    PI_CLOUD_LOG_LEVEL: 'silent',
    ...overrides,
  });
}

function createAgent(repositories: PersistenceRepositories, overrides: Partial<Parameters<PersistenceRepositories['agents']['create']>[0]> = {}): AgentRecord {
  return repositories.agents.create({
    repoUrl: 'https://github.com/example/repo',
    model: 'pi-model',
    workerImage: 'pi-cloud-worker:latest',
    ...overrides,
  });
}

async function waitForTerminalRun(repositories: PersistenceRepositories, runId: string): Promise<RunRecord> {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    const run = repositories.runs.getById(runId);
    if (run !== undefined && (run.status === 'FINISHED' || run.status === 'ERROR' || run.status === 'CANCELLED')) {
      return run;
    }
    await delay(10);
  }

  throw new Error(`Run did not finish: ${runId}`);
}

async function waitForEventPhase(repositories: PersistenceRepositories, runId: string, phase: string): Promise<void> {
  await waitFor(() =>
    repositories.runEvents.listForRun(runId).some((event) => {
      if (event.eventName !== 'status' || event.data === null || typeof event.data !== 'object' || Array.isArray(event.data)) {
        return false;
      }
      return (event.data as Record<string, unknown>).phase === phase;
    }),
  );
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    if (predicate()) {
      return;
    }
    await delay(10);
  }

  throw new Error('Condition was not met');
}

async function withTempPersistence(
  fn: (context: { readonly dataDir: string; readonly repositories: PersistenceRepositories }) => Promise<void>,
): Promise<void> {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-cloud-run-processor-'));
  const persistence = initializePersistence({ dataDir, encryptionKey: 'x'.repeat(32), reconcileActiveRuns: false });
  try {
    await fn({ dataDir, repositories: persistence.repositories });
  } finally {
    persistence.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
