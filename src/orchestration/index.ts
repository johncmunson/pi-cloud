import { existsSync, readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

import type { Logger } from 'pino';

import type { AppConfig } from '../config/index.js';
import { createSecretRedactor } from '../git/index.js';
import {
  createSqliteEventSink,
  mapPiRpcEventToPublicEvents,
  type EventSink,
  type TerminalResultEventData,
} from '../events/index.js';
import {
  createPiRpcProcessManager,
  persistActiveSessionPath,
  probeHotPiWorkerHealth,
  type PiRpcClient,
  type PiRpcError,
  type PiRpcProcessManager,
  type PiRpcState,
} from '../pi-rpc/index.js';
import {
  agentDataPaths,
  type AgentRecord,
  type PersistenceRepositories,
  type RunRecord,
  type RunStatus,
  type WorkerContainerRecord,
} from '../persistence/index.js';
import {
  WorkerManagerError,
  resolveWorkerResourceLimits,
  type DockerWorkerManager,
} from '../workers/index.js';
import {
  CONTROL_PROTOCOL_VERSION,
  GitWorkspaceError,
  LifecycleEventFileTailer,
  atomicWriteJsonFile,
  createWorkspacePreparer,
  writeRunControlFiles,
  type ControlFilePaths,
  type LifecycleEventRecord,
  type WorkspacePreparer,
  type WrittenRunControlFiles,
} from '../workspaces/index.js';

export interface RunOrchestrator {
  startRun(runId: string): void;
  cancelRun(runId: string): CancelRunResult;
  discardAgentRuns(agentId: string): void;
  close(): void;
}

export type CancelRunNotCancellableReason = 'terminal' | 'git_finalization';

export type CancelRunResult =
  | { readonly kind: 'cancelled'; readonly run: RunRecord }
  | { readonly kind: 'not_found' }
  | { readonly kind: 'not_cancellable'; readonly run: RunRecord; readonly reason: CancelRunNotCancellableReason };

export interface StubRunOrchestratorOptions {
  readonly repositories: PersistenceRepositories;
  readonly logger: Logger;
  readonly creatingDelayMs?: number;
  readonly runningDelayMs?: number;
}

export interface RunProcessorOrchestratorOptions {
  readonly config: AppConfig;
  readonly repositories: PersistenceRepositories;
  readonly workerManager: DockerWorkerManager;
  readonly logger: Logger;
  readonly workspacePreparer?: WorkspacePreparer;
  readonly piRpcProcessManager?: PiRpcProcessManager;
  readonly eventSink?: EventSink;
  readonly lifecyclePollIntervalMs?: number;
  readonly terminalArtifactWaitMs?: number;
  readonly idleSweepIntervalMs?: number;
  readonly finalizationTimeoutGraceMs?: number;
}

const DEFAULT_CREATING_DELAY_MS = 25;
const DEFAULT_RUNNING_DELAY_MS = 150;
const STUB_PHASE = 'stub_execution';
const DEFAULT_LIFECYCLE_POLL_INTERVAL_MS = 100;
const DEFAULT_TERMINAL_ARTIFACT_WAIT_MS = 5_000;
const DEFAULT_IDLE_SWEEP_INTERVAL_MS = 60_000;
const DEFAULT_FINALIZATION_TIMEOUT_GRACE_MS = 120_000;
const RPC_COMMAND_GRACE_MS = 30_000;
const STOP_SIGNAL_ABORT_GRACE_MS = 5_000;
const RUN_TIMEOUT_CODE = 'run_timeout';

interface ScheduledRun {
  readonly agentId: string;
  readonly timers: Set<NodeJS.Timeout>;
}

interface ActiveRunContext {
  readonly runId: string;
  readonly agentId: string;
  cancelled: boolean;
  timedOut: boolean;
  timeoutDuringFinalization: boolean;
  finalizationStarted: boolean;
  workerContainerId?: string;
  client?: PiRpcClient;
  observer?: RunArtifactObserver;
  controlFiles?: WrittenRunControlFiles;
  deadlineAt?: Date;
  timeoutTimer?: NodeJS.Timeout;
  finalizationGraceTimer?: NodeJS.Timeout;
  agentCompleted: boolean;
  redact: (value: string) => string;
  readonly assistantTextParts: string[];
}

interface RetainedHotWorker {
  readonly agentId: string;
  readonly worker: WorkerContainerRecord;
  readonly client: PiRpcClient;
  readonly redact: (value: string) => string;
}

interface HotFollowUpPreparation {
  readonly agent: AgentRecord;
  readonly worker: WorkerContainerRecord;
  readonly controlFiles: WrittenRunControlFiles;
  readonly client: PiRpcClient;
  readonly redact: (value: string) => string;
}

interface PublicRunError {
  readonly code: string;
  readonly message: string;
  readonly phase?: string;
  readonly retryable: boolean;
}

interface BranchMetadataFile {
  readonly runId?: string;
  readonly branchName?: string;
  readonly explicit?: boolean;
  readonly generated?: boolean;
  readonly baseCommit?: string;
  readonly startingRef?: string;
  readonly headCommit?: string;
  readonly [key: string]: unknown;
}

interface SetupResultFile {
  readonly runId?: string;
  readonly skipped?: boolean;
  readonly success?: boolean;
  readonly exitCode?: number;
  readonly killed?: boolean;
  readonly reason?: string;
  readonly [key: string]: unknown;
}

interface LifecycleErrorFile {
  readonly runId?: string;
  readonly code?: string;
  readonly message?: string;
  readonly phase?: string;
  readonly retryable?: boolean;
  readonly details?: unknown;
  readonly [key: string]: unknown;
}

interface FinalizationResultFile {
  readonly runId?: string;
  readonly branchName?: string;
  readonly success?: boolean;
  readonly noChanges?: boolean;
  readonly baseCommit?: string;
  readonly headCommit?: string;
  readonly commitSha?: string;
  readonly commitMessage?: string;
  readonly pushed?: boolean;
  readonly remote?: string;
  readonly error?: LifecycleErrorFile;
  readonly [key: string]: unknown;
}

interface RunArtifacts {
  readonly branch?: BranchMetadataFile;
  readonly setup?: SetupResultFile;
  readonly finalization?: FinalizationResultFile;
  readonly error?: LifecycleErrorFile;
}

interface TerminalRunBuildInput {
  readonly run: RunRecord;
  readonly agent: AgentRecord;
  readonly artifacts: RunArtifacts;
  readonly assistantText?: string;
  readonly state?: PiRpcState;
}

export interface BuiltTerminalRunResult {
  readonly status: Extract<RunStatus, 'FINISHED' | 'ERROR'>;
  readonly statusReason?: string;
  readonly error?: PublicRunError;
  readonly result: TerminalResultEventData;
  readonly finalAssistantText?: string;
  readonly branchMetadata?: Record<string, unknown>;
  readonly finalization?: Record<string, unknown>;
}

export function createStubRunOrchestrator(options: StubRunOrchestratorOptions): RunOrchestrator {
  return new StubRunOrchestrator(options);
}

export function createRunProcessorOrchestrator(options: RunProcessorOrchestratorOptions): RunOrchestrator {
  return new RunProcessorOrchestrator(options);
}

export function buildTerminalRunResult(input: TerminalRunBuildInput): BuiltTerminalRunResult {
  const branchMetadata = sanitizeBranchMetadata(input.artifacts.branch, input.agent);
  const finalization = sanitizeFinalization(input.artifacts.finalization);
  const finalAssistantText = normalizeOptionalString(input.assistantText) ?? extractFinalAssistantTextFromState(input.state);
  const lifecycleError = input.artifacts.error === undefined ? undefined : publicLifecycleError(input.artifacts.error);
  const setupError = setupErrorFor(input.artifacts.setup);
  const finalizationError = finalizationErrorFor(input.artifacts.finalization);
  const publicError = lifecycleError ?? setupError ?? finalizationError;

  if (publicError !== undefined) {
    const result = compactObject({
      status: 'ERROR',
      statusReason: publicError.code,
      error: publicError,
      branch: branchMetadata,
      finalization,
      finalAssistantText,
      noChanges: input.artifacts.finalization?.noChanges === true,
      commitSha: stringOrUndefined(input.artifacts.finalization?.commitSha),
    }) as TerminalResultEventData;

    return {
      status: 'ERROR',
      statusReason: publicError.code,
      error: publicError,
      result,
      finalAssistantText,
      branchMetadata,
      finalization,
    };
  }

  const finalizationFile = input.artifacts.finalization;
  if (finalizationFile === undefined || finalizationFile.success !== true) {
    const error: PublicRunError = {
      code: 'lifecycle_result_missing',
      message: 'Pi lifecycle did not produce a successful finalization result',
      phase: 'git_finalization',
      retryable: true,
    };
    return {
      status: 'ERROR',
      statusReason: error.code,
      error,
      result: compactObject({ status: 'ERROR', statusReason: error.code, error, branch: branchMetadata, finalization, finalAssistantText }) as TerminalResultEventData,
      finalAssistantText,
      branchMetadata,
      finalization,
    };
  }

  const noChanges = finalizationFile.noChanges === true;
  const result = compactObject({
    status: 'FINISHED',
    branch: branchMetadata,
    branchName: stringOrUndefined(finalizationFile.branchName) ?? branchMetadata?.branchName,
    noChanges,
    commitSha: noChanges ? undefined : stringOrUndefined(finalizationFile.commitSha),
    pushed: booleanOrUndefined(finalizationFile.pushed),
    remote: stringOrUndefined(finalizationFile.remote),
    headCommit: stringOrUndefined(finalizationFile.headCommit),
    baseCommit: stringOrUndefined(finalizationFile.baseCommit) ?? branchMetadata?.baseCommit,
    finalAssistantText,
  }) as TerminalResultEventData;

  return {
    status: 'FINISHED',
    result,
    finalAssistantText,
    branchMetadata,
    finalization,
  };
}

class RunProcessorOrchestrator implements RunOrchestrator {
  private readonly config: AppConfig;
  private readonly repositories: PersistenceRepositories;
  private readonly workerManager: DockerWorkerManager;
  private readonly workspacePreparer: WorkspacePreparer;
  private readonly piRpcProcessManager: PiRpcProcessManager;
  private readonly eventSink: EventSink;
  private readonly logger: Logger;
  private readonly lifecyclePollIntervalMs: number;
  private readonly terminalArtifactWaitMs: number;
  private readonly idleSweepIntervalMs: number;
  private readonly finalizationTimeoutGraceMs: number;
  private readonly activeRuns = new Map<string, ActiveRunContext>();
  private readonly hotWorkers = new Map<string, RetainedHotWorker>();
  private idleSweepTimer: NodeJS.Timeout | undefined;
  private closed = false;

  constructor(options: RunProcessorOrchestratorOptions) {
    this.config = options.config;
    this.repositories = options.repositories;
    this.workerManager = options.workerManager;
    this.logger = options.logger;
    this.workspacePreparer = options.workspacePreparer ?? createWorkspacePreparer({
      config: options.config,
      repositories: options.repositories,
      workerManager: options.workerManager,
    });
    this.piRpcProcessManager = options.piRpcProcessManager ?? createPiRpcProcessManager({
      config: options.config,
      repositories: options.repositories,
      workerManager: options.workerManager,
      logger: options.logger,
    });
    this.eventSink = options.eventSink ?? createSqliteEventSink({ repositories: options.repositories, logger: options.logger });
    this.lifecyclePollIntervalMs = options.lifecyclePollIntervalMs ?? DEFAULT_LIFECYCLE_POLL_INTERVAL_MS;
    this.terminalArtifactWaitMs = options.terminalArtifactWaitMs ?? DEFAULT_TERMINAL_ARTIFACT_WAIT_MS;
    this.idleSweepIntervalMs = options.idleSweepIntervalMs ?? DEFAULT_IDLE_SWEEP_INTERVAL_MS;
    this.finalizationTimeoutGraceMs = options.finalizationTimeoutGraceMs ?? DEFAULT_FINALIZATION_TIMEOUT_GRACE_MS;
    this.startIdleSweeper();
  }

  startRun(runId: string): void {
    if (this.closed || this.activeRuns.has(runId)) {
      return;
    }

    const run = this.repositories.runs.getById(runId);
    if (run === undefined || !isActiveRun(run)) {
      return;
    }

    const context: ActiveRunContext = {
      runId,
      agentId: run.agentId,
      cancelled: false,
      timedOut: false,
      timeoutDuringFinalization: false,
      finalizationStarted: false,
      agentCompleted: false,
      redact: createSecretRedactor([this.config.githubToken]),
      assistantTextParts: [],
    };
    this.activeRuns.set(runId, context);
    this.eventSink.appendStatus(runId, { status: run.status, phase: 'queued' });

    void this.processRun(context).catch((error: unknown) => {
      this.logger.error({ err: error, runId }, 'Run processor crashed');
    });
  }

  cancelRun(runId: string): CancelRunResult {
    const run = this.repositories.runs.getById(runId);
    if (run === undefined) {
      return { kind: 'not_found' };
    }

    if (!isActiveRun(run)) {
      return { kind: 'not_cancellable', run, reason: 'terminal' };
    }

    const context = this.activeRuns.get(runId);
    if (this.isFinalizationStarted(run, context)) {
      return { kind: 'not_cancellable', run, reason: 'git_finalization' };
    }

    if (context !== undefined) {
      context.cancelled = true;
      this.clearRunTimers(context);
      void this.stopActiveRun(context, 'cancelled').catch((error: unknown) => {
        this.logger.warn({ err: error, runId, agentId: context.agentId }, 'failed to stop active Run during cancellation');
      });
    }

    const cancelled = this.markCancelled(runId);
    if (cancelled === undefined) {
      return { kind: 'not_found' };
    }

    this.activeRuns.delete(runId);
    return { kind: 'cancelled', run: cancelled };
  }

  discardAgentRuns(agentId: string): void {
    for (const [runId, context] of this.activeRuns.entries()) {
      if (context.agentId !== agentId) {
        continue;
      }

      context.cancelled = true;
      this.clearRunTimers(context);
      void this.writeStopSignal(context, 'cancelled').catch((error: unknown) => {
        this.logger.warn({ err: error, runId, agentId }, 'failed to write stop signal during Agent deletion');
      });
      void context.client?.abort({ timeoutMs: STOP_SIGNAL_ABORT_GRACE_MS }).catch((error: unknown) => {
        this.logger.warn({ err: error, runId, agentId }, 'failed to abort Pi RPC process during Agent deletion');
      });
      context.client?.close();
      context.observer?.stop();
      this.activeRuns.delete(runId);
    }

    this.closeHotWorkerForAgent(agentId);
    void this.workerManager.removeWorkerForAgent(agentId).catch((error: unknown) => {
      this.logger.warn({ err: error, agentId }, 'failed to remove worker during Agent deletion');
    });
  }

  close(): void {
    this.closed = true;
    if (this.idleSweepTimer !== undefined) {
      clearInterval(this.idleSweepTimer);
      this.idleSweepTimer = undefined;
    }
    for (const context of this.activeRuns.values()) {
      context.cancelled = true;
      this.clearRunTimers(context);
      context.client?.close();
      context.observer?.stop();
    }
    this.activeRuns.clear();
    for (const retained of this.hotWorkers.values()) {
      retained.client.close();
    }
    this.hotWorkers.clear();
  }

  private async processRun(context: ActiveRunContext): Promise<void> {
    try {
      await this.runLifecycle(context);
    } catch (error) {
      const current = this.repositories.runs.getById(context.runId);
      if (context.cancelled || current?.status === 'CANCELLED') {
        return;
      }

      if (context.timedOut || current?.statusReason === RUN_TIMEOUT_CODE || error instanceof TimeoutRunError) {
        if (current === undefined || current.status !== 'ERROR' || current.result === undefined || !this.eventSink.hasEvent(context.runId, 'done')) {
          await this.terminalizeRunTimeout(context, { gitStateUncertain: context.timeoutDuringFinalization });
        }
        return;
      }

      if (current !== undefined && isTerminalRun(current)) {
        if (current.status === 'ERROR') {
          context.observer?.stop();
          await this.terminalizeError(context.runId, this.redactPublicError(context, publicErrorFromPersistedRun(current)));
        }
        return;
      }

      const publicError = this.redactPublicError(context, publicErrorFromUnknown(error));
      const removeWorker = shouldRemoveWorkerAfterError(publicError);
      context.observer?.stop();
      await this.terminalizeError(context.runId, publicError);
      if (removeWorker) {
        await this.removeWorkerBestEffort(context.agentId, context.runId, 'error_cleanup', false);
      }
    } finally {
      this.clearRunTimers(context);
      context.observer?.stop();
      this.activeRuns.delete(context.runId);
    }
  }

  private async runLifecycle(context: ActiveRunContext): Promise<void> {
    const run = this.getActiveRunOrThrow(context.runId);
    const agent = this.getAgentOrThrow(run.agentId);
    const startedAt = new Date();
    const limits = resolveWorkerResourceLimits(agent.resourceLimits, this.config);
    const deadlineAt = new Date(startedAt.getTime() + limits.runTimeoutSeconds * 1000);
    context.deadlineAt = deadlineAt;
    this.armRunTimeout(context, deadlineAt);

    if (run.status === 'CREATING') {
      this.repositories.runs.updateStatus(run.id, { status: 'RUNNING', startedAt: startedAt.toISOString() });
    }

    const latestAgent = this.getAgentOrThrow(agent.id);
    const firstRun = isFirstRun(latestAgent);
    const hotPreparation = firstRun ? undefined : await this.tryPrepareHotFollowUp(context, latestAgent, run, deadlineAt);

    let worker: WorkerContainerRecord;
    let preparedAgent: AgentRecord;
    let controlFiles: WrittenRunControlFiles;
    let client: PiRpcClient | undefined;
    let redact = context.redact;

    if (hotPreparation !== undefined) {
      worker = hotPreparation.worker;
      preparedAgent = hotPreparation.agent;
      controlFiles = hotPreparation.controlFiles;
      client = hotPreparation.client;
      redact = hotPreparation.redact;
      context.workerContainerId = worker.dockerContainerId;
      context.client = client;
      context.redact = redact;
      context.controlFiles = controlFiles;
    } else {
      this.eventSink.appendStatus(run.id, { status: 'RUNNING', phase: 'worker_startup', message: 'starting worker container' });
      worker = await this.workerManager.createIdleWorker(latestAgent);
      context.workerContainerId = worker.dockerContainerId;
      await this.throwIfStoppedAfterWorker(context);

      this.eventSink.appendStatus(run.id, { status: 'RUNNING', phase: 'cloning', message: 'preparing repository checkout' });
      const refreshedAgent = this.getAgentOrThrow(agent.id);
      const prepared = firstRun
        ? await this.workspacePreparer.prepareColdFirstRun({ agent: refreshedAgent, run, workerContainerId: worker.dockerContainerId, deadlineAt })
        : await this.workspacePreparer.prepareColdFollowUp({ agent: refreshedAgent, run, workerContainerId: worker.dockerContainerId, deadlineAt });
      this.throwIfStopped(context);
      preparedAgent = prepared.agent;
      controlFiles = prepared.controlFiles;
      context.controlFiles = controlFiles;
    }

    const observer = new RunArtifactObserver({
      config: this.config,
      repositories: this.repositories,
      eventSink: this.eventSink,
      logger: this.logger,
      agentId: preparedAgent.id,
      runId: run.id,
      paths: controlFiles.paths,
      pollIntervalMs: this.lifecyclePollIntervalMs,
      onFinalizationStarted: () => {
        context.finalizationStarted = true;
      },
    });
    context.observer = observer;
    observer.start();

    if (hotPreparation === undefined) {
      this.eventSink.appendStatus(run.id, { status: 'RUNNING', phase: 'starting_pi', message: 'starting Pi RPC process' });
      const piProcess = await this.piRpcProcessManager.startPiRpcProcess({
        agent: preparedAgent,
        run,
        workerContainerId: worker.dockerContainerId,
        resumeFromActiveSession: !firstRun && preparedAgent.activeSessionPath !== undefined,
        persistRawEvents: this.config.debugRawPiEvents,
        onEvent: (event) => {
          const activeContext = this.activeContextForAgent(preparedAgent.id);
          if (activeContext !== undefined) {
            this.handlePiEvent(activeContext, event, redact);
          }
        },
        onProtocolError: (error) => {
          this.logger.warn({ err: error, runId: run.id }, 'Pi RPC protocol error');
        },
      });
      redact = piProcess.environment.redact;
      client = piProcess.client;
      context.client = client;
      context.redact = redact;
      this.throwIfStopped(context);

      await persistActiveSessionPath(this.repositories, preparedAgent, client, { timeoutMs: RPC_COMMAND_GRACE_MS });
    }

    if (client === undefined) {
      throw new Error(`Pi RPC client was not initialized for Run ${run.id}`);
    }

    this.eventSink.appendStatus(run.id, { status: 'RUNNING', phase: 'agent', message: 'sending prompt to Pi agent' });
    await client.sendPrompt(run.promptText, { timeoutMs: remainingTimeoutMs(deadlineAt) + this.finalizationTimeoutGraceMs + RPC_COMMAND_GRACE_MS });
    await this.waitForAgentCompletionOrTerminalArtifact(context, deadlineAt);
    this.throwIfStopped(context, { allowFinalizationTimeout: true });

    const terminalArtifactWaitMs = context.finalizationStarted ? this.finalizationTimeoutGraceMs + RPC_COMMAND_GRACE_MS : this.terminalArtifactWaitMs;
    await observer.waitForTerminalArtifact(terminalArtifactWaitMs);
    await observer.flush();

    const state = await this.persistSessionAfterRun(preparedAgent, client);
    const assistantText = await this.finalAssistantTextForRun(context, client);
    const artifacts = await readRunArtifacts(controlFiles.paths);
    const refreshedAgent = this.repositories.agents.getById(preparedAgent.id) ?? preparedAgent;
    const terminal = buildTerminalRunResult({
      run,
      agent: refreshedAgent,
      artifacts,
      assistantText,
      state,
    });

    if (context.timedOut) {
      await this.terminalizeRunTimeout(context, {
        terminal,
        gitStateUncertain: context.timeoutDuringFinalization && artifacts.finalization === undefined,
      });
      client.close();
      await this.removeWorkerBestEffort(preparedAgent.id, run.id, 'timeout_cleanup', false);
      return;
    }

    if (terminal.status === 'FINISHED') {
      await this.finishSuccessfulRun(context, run, terminal, worker, limits.containerIdleTtlSeconds, client, redact);
      return;
    }

    const terminalError = this.redactPublicError(context, terminal.error ?? publicErrorFromTerminalResult(terminal));
    const removeWorker = shouldRemoveWorkerAfterError(terminalError);
    if (!removeWorker) {
      await this.retainWorkerAfterTerminalError(run, worker, limits.containerIdleTtlSeconds, client, redact);
    }

    context.observer?.stop();
    await this.terminalizeError(run.id, terminalError, terminal);
    if (removeWorker) {
      client.close();
      this.hotWorkers.delete(preparedAgent.id);
      await this.removeWorkerBestEffort(preparedAgent.id, run.id, 'lifecycle_error_cleanup', false);
    }
  }

  private async tryPrepareHotFollowUp(
    context: ActiveRunContext,
    agent: AgentRecord,
    run: RunRecord,
    deadlineAt: Date,
  ): Promise<HotFollowUpPreparation | undefined> {
    const retained = this.hotWorkers.get(agent.id);
    const persisted = this.repositories.workerContainers.getForAgent(agent.id);
    if (retained === undefined || persisted === undefined || retained.worker.dockerContainerId !== persisted.dockerContainerId) {
      if (retained !== undefined) {
        retained.client.close();
        this.hotWorkers.delete(agent.id);
      }
      return undefined;
    }

    this.hotWorkers.delete(agent.id);
    this.eventSink.appendStatus(run.id, { status: 'RUNNING', phase: 'hot_resume', message: 'checking retained worker' });

    let healthy = false;
    let probe: unknown = persisted.probe;
    try {
      const health = await probeHotPiWorkerHealth({
        workerManager: this.workerManager,
        workerContainerId: persisted.dockerContainerId,
        client: retained.client,
        timeoutMs: RPC_COMMAND_GRACE_MS,
      });
      healthy = health.healthy;
      probe = health.container;
    } catch (error) {
      this.logger.warn({ err: error, agentId: agent.id, runId: run.id }, 'hot worker health check failed');
    }

    this.throwIfStopped(context);

    if (!healthy || retained.client.closed) {
      retained.client.close();
      await this.removeWorkerBestEffort(agent.id, run.id, 'hot_resume_unhealthy');
      return undefined;
    }

    const now = new Date().toISOString();
    const worker = this.repositories.workerContainers.upsert({
      agentId: agent.id,
      dockerContainerId: persisted.dockerContainerId,
      image: persisted.image,
      state: 'running',
      lastSeenAt: now,
      probe,
    });
    context.workerContainerId = worker.dockerContainerId;
    context.client = retained.client;
    context.redact = retained.redact;
    const controlFiles = await this.writeHotFollowUpControlFiles(agent, run, deadlineAt);
    context.controlFiles = controlFiles;
    this.throwIfStopped(context);

    this.eventSink.appendStatus(run.id, {
      status: 'RUNNING',
      phase: 'hot_resume',
      message: 'reusing retained worker and Pi session',
    });

    return {
      agent,
      worker,
      controlFiles,
      client: retained.client,
      redact: retained.redact,
    };
  }

  private async writeHotFollowUpControlFiles(agent: AgentRecord, run: RunRecord, deadlineAt: Date): Promise<WrittenRunControlFiles> {
    const resolvedStartingRef = agent.resolvedStartingRef ?? agent.startingRef;
    if (agent.branchName === undefined || agent.baseCommit === undefined || resolvedStartingRef === undefined) {
      throw new GitWorkspaceError({
        code: 'git_followup_state_missing',
        message: 'Hot follow-up requires stored branch name, resolved starting ref, and base commit',
        phase: 'git_checkout',
        retryable: false,
        details: {
          hasBranchName: agent.branchName !== undefined,
          hasBaseCommit: agent.baseCommit !== undefined,
          hasResolvedStartingRef: resolvedStartingRef !== undefined,
        },
      });
    }

    return writeRunControlFiles({
      dataDir: this.config.dataDir,
      agent,
      run,
      coldStart: false,
      deadlineAt,
      resolvedStartingRef,
      baseCommit: agent.baseCommit,
      branchName: agent.branchName,
    });
  }

  private activeContextForAgent(agentId: string): ActiveRunContext | undefined {
    for (const context of this.activeRuns.values()) {
      if (context.agentId === agentId) {
        return context;
      }
    }

    return undefined;
  }

  private handlePiEvent(context: ActiveRunContext, event: Record<string, unknown>, redact: (value: string) => string): void {
    const current = this.repositories.runs.getById(context.runId);
    if (current === undefined || isTerminalRun(current)) {
      return;
    }

    if (event.type === 'agent_end') {
      context.agentCompleted = true;
    }

    const publicEvents = mapPiRpcEventToPublicEvents(event, {
      exposeThinkingEvents: this.config.exposeThinkingEvents,
      redact,
    });

    for (const publicEvent of publicEvents) {
      this.eventSink.append(context.runId, publicEvent.eventName, publicEvent.data);
      if (publicEvent.eventName === 'assistant') {
        const text = textFromEventData(publicEvent.data);
        if (text !== undefined) {
          context.assistantTextParts.push(text);
        }
      }
    }
  }

  private async waitForAgentCompletionOrTerminalArtifact(context: ActiveRunContext, deadlineAt: Date): Promise<void> {
    const deadlineMs = deadlineAt.getTime() + this.finalizationTimeoutGraceMs + RPC_COMMAND_GRACE_MS;

    while (Date.now() <= deadlineMs) {
      await context.observer?.flush();
      if (
        context.agentCompleted ||
        context.observer?.hasTerminalArtifact() === true ||
        context.observer?.hasFinalizationStarted() === true ||
        context.cancelled ||
        context.timedOut ||
        !this.isRunStillActive(context.runId)
      ) {
        return;
      }
      await sleep(100);
    }
  }

  private async persistSessionAfterRun(agent: AgentRecord, client: PiRpcClient): Promise<PiRpcState | undefined> {
    try {
      const updated = await persistActiveSessionPath(this.repositories, agent, client, { timeoutMs: RPC_COMMAND_GRACE_MS });
      return updated.activeSessionPath === undefined ? undefined : await client.getState({ timeoutMs: RPC_COMMAND_GRACE_MS });
    } catch (error) {
      this.logger.warn({ err: error, agentId: agent.id }, 'failed to persist Pi session after Run');
      return undefined;
    }
  }

  private async finalAssistantTextForRun(context: ActiveRunContext, client: PiRpcClient | undefined): Promise<string | undefined> {
    const streamed = normalizeOptionalString(context.assistantTextParts.join(''));
    if (streamed !== undefined || client === undefined || client.closed) {
      return streamed;
    }

    try {
      const text = await client.getLastAssistantText({ timeoutMs: STOP_SIGNAL_ABORT_GRACE_MS });
      return text === undefined ? undefined : context.redact(text);
    } catch (error) {
      this.logger.warn({ err: error, runId: context.runId, agentId: context.agentId }, 'failed to fetch final assistant text from Pi RPC');
      return undefined;
    }
  }

  private async finishSuccessfulRun(
    context: ActiveRunContext,
    run: RunRecord,
    terminal: BuiltTerminalRunResult,
    worker: WorkerContainerRecord,
    containerIdleTtlSeconds: number,
    client: PiRpcClient,
    redact: (value: string) => string,
  ): Promise<void> {
    this.persistLineageFromTerminal(run.agentId, terminal);
    this.eventSink.appendStatus(run.id, { status: 'RUNNING', phase: 'cleanup', message: 'recording worker idle retention' });
    const now = new Date().toISOString();
    if (containerIdleTtlSeconds <= 0 || client.closed) {
      client.close();
      this.hotWorkers.delete(run.agentId);
      await this.removeWorkerBestEffort(run.agentId, run.id, 'cleanup');
    } else {
      const idleWorker = this.repositories.workerContainers.upsert({
        agentId: run.agentId,
        dockerContainerId: worker.dockerContainerId,
        image: worker.image,
        state: 'idle',
        lastSeenAt: now,
        idleSince: now,
        probe: worker.probe,
      });
      this.hotWorkers.set(run.agentId, { agentId: run.agentId, worker: idleWorker, client, redact });
      this.eventSink.appendStatus(run.id, {
        status: 'RUNNING',
        phase: 'idle_retention',
        message: 'worker retained for idle follow-up window',
      });
    }
    context.client = client;
    context.observer?.stop();

    const finishedAt = new Date().toISOString();
    this.repositories.runs.updateStatus(run.id, {
      status: 'FINISHED',
      finishedAt,
      result: terminal.result,
      finalAssistantText: terminal.finalAssistantText,
      branchMetadata: terminal.branchMetadata,
      finalization: terminal.finalization,
    });
    this.eventSink.appendStatus(run.id, { status: 'FINISHED', phase: 'completed' });
    this.eventSink.appendTerminalEvents(run.id, terminal.result, { runId: run.id, status: 'FINISHED' });
  }

  private async retainWorkerAfterTerminalError(
    run: RunRecord,
    worker: WorkerContainerRecord,
    containerIdleTtlSeconds: number,
    client: PiRpcClient,
    redact: (value: string) => string,
  ): Promise<void> {
    if (containerIdleTtlSeconds <= 0 || client.closed) {
      client.close();
      this.hotWorkers.delete(run.agentId);
      await this.removeWorkerBestEffort(run.agentId, run.id, 'cleanup', false);
      return;
    }

    const now = new Date().toISOString();
    const idleWorker = this.repositories.workerContainers.upsert({
      agentId: run.agentId,
      dockerContainerId: worker.dockerContainerId,
      image: worker.image,
      state: 'idle',
      lastSeenAt: now,
      idleSince: now,
      probe: worker.probe,
    });
    this.hotWorkers.set(run.agentId, { agentId: run.agentId, worker: idleWorker, client, redact });
  }

  private armRunTimeout(context: ActiveRunContext, deadlineAt: Date): void {
    const delayMs = Math.max(0, deadlineAt.getTime() - Date.now());
    context.timeoutTimer = setTimeout(() => {
      void this.handleRunTimeout(context).catch((error: unknown) => {
        this.logger.error({ err: error, runId: context.runId, agentId: context.agentId }, 'Run timeout handler failed');
      });
    }, delayMs);
    context.timeoutTimer.unref?.();
  }

  private async handleRunTimeout(context: ActiveRunContext): Promise<void> {
    if (context.timedOut || !this.isRunStillActive(context.runId)) {
      return;
    }

    context.timedOut = true;
    context.finalizationStarted = this.isFinalizationStarted(this.repositories.runs.getById(context.runId), context);

    if (context.finalizationStarted) {
      context.timeoutDuringFinalization = true;
      this.eventSink.appendStatus(context.runId, {
        status: 'RUNNING',
        phase: 'git_finalization_timeout_grace',
        message: 'run timeout reached during Git finalization; waiting briefly for finalization metadata',
      });
      this.scheduleFinalizationGraceTimer(context);
      return;
    }

    this.eventSink.appendStatus(context.runId, {
      status: 'RUNNING',
      phase: 'timeout',
      message: 'run timeout reached; stopping worker before Git finalization',
    });
    await this.stopActiveRun(context, 'timeout');
    await this.terminalizeRunTimeout(context, { gitStateUncertain: false });
  }

  private scheduleFinalizationGraceTimer(context: ActiveRunContext): void {
    if (context.finalizationGraceTimer !== undefined) {
      return;
    }

    context.finalizationGraceTimer = setTimeout(() => {
      void this.handleFinalizationGraceExpired(context).catch((error: unknown) => {
        this.logger.error({ err: error, runId: context.runId, agentId: context.agentId }, 'finalization timeout grace handler failed');
      });
    }, Math.max(0, this.finalizationTimeoutGraceMs));
    context.finalizationGraceTimer.unref?.();
  }

  private async handleFinalizationGraceExpired(context: ActiveRunContext): Promise<void> {
    if (!this.isRunStillActive(context.runId)) {
      return;
    }

    context.timedOut = true;
    context.timeoutDuringFinalization = true;
    await context.observer?.flush().catch((error: unknown) => {
      this.logger.warn({ err: error, runId: context.runId }, 'failed to flush lifecycle artifacts after finalization timeout grace');
    });
    this.eventSink.appendStatus(context.runId, {
      status: 'RUNNING',
      phase: 'git_finalization_timeout_kill',
      message: 'Git finalization did not complete during timeout grace; removing worker',
    });
    await this.stopActiveRun(context, 'timeout');
    await this.terminalizeRunTimeout(context, { gitStateUncertain: true });
  }

  private async stopActiveRun(context: ActiveRunContext, reason: 'cancelled' | 'timeout'): Promise<void> {
    await this.writeStopSignal(context, reason).catch((error: unknown) => {
      this.logger.warn({ err: error, runId: context.runId, agentId: context.agentId, reason }, 'failed to write Run stop signal');
    });

    await context.client?.abort({ timeoutMs: STOP_SIGNAL_ABORT_GRACE_MS }).catch((error: unknown) => {
      this.logger.warn({ err: error, runId: context.runId, agentId: context.agentId, reason }, 'failed to abort Pi RPC process');
    });
    context.client?.close();
    context.observer?.stop();
    this.closeHotWorkerForAgent(context.agentId);

    if (context.workerContainerId !== undefined) {
      await this.workerManager.removeWorkerForAgent(context.agentId).catch((error: unknown) => {
        this.logger.warn({ err: error, runId: context.runId, agentId: context.agentId, reason }, 'failed to remove worker while stopping Run');
        return false;
      });
    }
  }

  private async writeStopSignal(context: ActiveRunContext, reason: 'cancelled' | 'timeout'): Promise<void> {
    const runDirectory = context.controlFiles?.paths.runDirectory ?? path.join(agentDataPaths(this.config.dataDir, context.agentId).controlRuns, context.runId);
    await atomicWriteJsonFile(path.join(runDirectory, 'stop.json'), {
      protocolVersion: CONTROL_PROTOCOL_VERSION,
      runId: context.runId,
      agentId: context.agentId,
      reason,
      ts: new Date().toISOString(),
    });
  }

  private async terminalizeRunTimeout(
    context: ActiveRunContext,
    options: { readonly terminal?: BuiltTerminalRunResult; readonly gitStateUncertain: boolean },
  ): Promise<RunRecord | undefined> {
    const current = this.repositories.runs.getById(context.runId);
    if (current === undefined) {
      return undefined;
    }

    if (current.status === 'CANCELLED') {
      return current;
    }

    const terminal = options.terminal ?? (await this.buildTerminalSnapshot(context));
    const error = this.redactPublicError(context, runTimeoutPublicError(context.timeoutDuringFinalization, options.gitStateUncertain));
    const result = buildTimeoutResult(error, terminal, options.gitStateUncertain);
    context.observer?.stop();
    const finishedAt = current.finishedAt ?? new Date().toISOString();
    const shouldUpdateRun = current.status !== 'ERROR' || current.statusReason !== RUN_TIMEOUT_CODE || current.result === undefined;
    const updated = shouldUpdateRun
      ? this.repositories.runs.updateStatus(context.runId, {
          status: 'ERROR',
          statusReason: RUN_TIMEOUT_CODE,
          error,
          result,
          finalAssistantText: terminal?.finalAssistantText,
          branchMetadata: terminal?.branchMetadata,
          finalization: terminal?.finalization,
          finishedAt,
        })
      : current;

    if (!this.eventSink.hasEvent(context.runId, 'error')) {
      this.eventSink.appendError(context.runId, error);
    }
    this.eventSink.appendTerminalEvents(context.runId, result, { runId: context.runId, status: 'ERROR' });
    this.activeRuns.delete(context.runId);

    return updated;
  }

  private async buildTerminalSnapshot(context: ActiveRunContext): Promise<BuiltTerminalRunResult | undefined> {
    const run = this.repositories.runs.getById(context.runId);
    const agent = this.repositories.agents.getById(context.agentId);
    if (run === undefined || agent === undefined || context.controlFiles === undefined) {
      return undefined;
    }

    await context.observer?.flush().catch((error: unknown) => {
      this.logger.warn({ err: error, runId: context.runId }, 'failed to flush lifecycle artifacts for terminal timeout snapshot');
    });
    const artifacts = await readRunArtifacts(context.controlFiles.paths).catch((error: unknown) => {
      this.logger.warn({ err: error, runId: context.runId }, 'failed to read lifecycle artifacts for terminal timeout snapshot');
      return undefined;
    });
    if (artifacts === undefined) {
      return undefined;
    }

    return buildTerminalRunResult({
      run,
      agent,
      artifacts,
      assistantText: await this.finalAssistantTextForRun(context, context.client),
    });
  }

  private clearRunTimers(context: ActiveRunContext): void {
    if (context.timeoutTimer !== undefined) {
      clearTimeout(context.timeoutTimer);
      context.timeoutTimer = undefined;
    }
    if (context.finalizationGraceTimer !== undefined) {
      clearTimeout(context.finalizationGraceTimer);
      context.finalizationGraceTimer = undefined;
    }
  }

  private isRunStillActive(runId: string): boolean {
    const run = this.repositories.runs.getById(runId);
    return run !== undefined && isActiveRun(run);
  }

  private isFinalizationStarted(run: RunRecord | undefined, context: ActiveRunContext | undefined): boolean {
    if (run?.finalization !== undefined || context?.finalizationStarted === true || context?.observer?.hasFinalizationStarted() === true) {
      return true;
    }

    if (run === undefined) {
      return false;
    }

    return this.repositories.runEvents.listForRun(run.id).some((event) => {
      if (event.eventName !== 'status' || event.data === null || typeof event.data !== 'object' || Array.isArray(event.data)) {
        return false;
      }
      return (event.data as Record<string, unknown>).phase === 'git_finalization';
    });
  }

  private redactPublicError(context: ActiveRunContext, error: PublicRunError): PublicRunError {
    return {
      ...error,
      code: context.redact(error.code),
      message: context.redact(error.message),
      phase: error.phase === undefined ? undefined : context.redact(error.phase),
    };
  }

  private async throwIfStoppedAfterWorker(context: ActiveRunContext): Promise<void> {
    try {
      this.throwIfStopped(context);
    } catch (error) {
      if (error instanceof CancelledRunError || error instanceof TimeoutRunError) {
        await this.removeWorkerBestEffort(context.agentId, context.runId, 'stopped_cleanup', false);
      }
      throw error;
    }
  }

  private async terminalizeError(
    runId: string,
    error: PublicRunError,
    terminal?: BuiltTerminalRunResult,
  ): Promise<RunRecord | undefined> {
    const current = this.repositories.runs.getById(runId);
    if (current === undefined) {
      return undefined;
    }

    if (current.status === 'CANCELLED') {
      return current;
    }

    const result = terminal?.result ?? (compactObject({ status: 'ERROR', statusReason: error.code, error }) as TerminalResultEventData);
    const finishedAt = current.finishedAt ?? new Date().toISOString();
    const shouldUpdateRun = current.status !== 'ERROR' || current.result === undefined;
    const updated = shouldUpdateRun
      ? this.repositories.runs.updateStatus(runId, {
          status: 'ERROR',
          statusReason: error.code,
          error,
          result,
          finalAssistantText: terminal?.finalAssistantText,
          branchMetadata: terminal?.branchMetadata,
          finalization: terminal?.finalization,
          finishedAt,
        })
      : current;

    if (!this.eventSink.hasEvent(runId, 'error')) {
      this.eventSink.appendError(runId, error);
    }
    this.eventSink.appendTerminalEvents(runId, result, { runId, status: 'ERROR' });

    return updated;
  }

  private markCancelled(runId: string): RunRecord | undefined {
    const finishedAt = new Date().toISOString();
    const result = { status: 'CANCELLED', statusReason: 'user_cancelled' };
    const cancelled = this.repositories.runs.updateStatus(runId, {
      status: 'CANCELLED',
      statusReason: 'user_cancelled',
      finishedAt,
      result,
    });
    this.eventSink.appendStatus(runId, { status: 'CANCELLED', phase: 'cancelled' });
    this.eventSink.appendTerminalEvents(runId, result, { runId, status: 'CANCELLED' });
    return cancelled;
  }

  private persistLineageFromTerminal(agentId: string, terminal: BuiltTerminalRunResult): void {
    const agent = this.repositories.agents.getById(agentId);
    if (agent === undefined) {
      return;
    }

    const branch = recordOrUndefined(terminal.branchMetadata);
    const finalization = recordOrUndefined(terminal.finalization);
    const result = recordOrUndefined(terminal.result);
    const branchName = firstStringFromRecords([branch, finalization, result], ['branchName']) ?? agent.branchName;
    const baseCommit = firstStringFromRecords([branch, finalization, result], ['baseCommit']) ?? agent.baseCommit;
    const resolvedStartingRef = firstStringFromRecords([branch], ['startingRef']) ?? agent.resolvedStartingRef;

    if (branchName === agent.branchName && baseCommit === agent.baseCommit && resolvedStartingRef === agent.resolvedStartingRef) {
      return;
    }

    this.repositories.agents.updateGitMetadata(agentId, {
      branchName,
      baseCommit,
      resolvedStartingRef,
      branchIsExplicit: agent.branchIsExplicit,
    });
  }

  private async removeWorkerBestEffort(agentId: string, runId: string, phase: string, emitStatus = true): Promise<void> {
    if (emitStatus) {
      this.eventSink.appendStatus(runId, { status: this.currentRunStatus(runId) ?? 'RUNNING', phase, message: 'removing worker container' });
    }
    this.closeHotWorkerForAgent(agentId);
    try {
      await this.workerManager.removeWorkerForAgent(agentId);
    } catch (error) {
      this.logger.warn({ err: error, agentId, runId }, 'failed to remove worker container');
    }
  }

  private closeHotWorkerForAgent(agentId: string): void {
    const retained = this.hotWorkers.get(agentId);
    if (retained === undefined) {
      return;
    }

    retained.client.close();
    this.hotWorkers.delete(agentId);
  }

  private startIdleSweeper(): void {
    if (this.idleSweepIntervalMs <= 0 || this.idleSweepTimer !== undefined) {
      return;
    }

    this.idleSweepTimer = setInterval(() => {
      void this.sweepIdleWorkers().catch((error: unknown) => {
        this.logger.warn({ err: error }, 'idle worker sweeper failed');
      });
    }, this.idleSweepIntervalMs);
    this.idleSweepTimer.unref?.();
  }

  private async sweepIdleWorkers(now: Date = new Date()): Promise<void> {
    for (const worker of this.repositories.workerContainers.list()) {
      if (worker.state !== 'idle' || worker.idleSince === undefined) {
        continue;
      }

      if (this.repositories.runs.getActiveForAgent(worker.agentId) !== undefined) {
        continue;
      }

      const agent = this.repositories.agents.getById(worker.agentId);
      if (agent === undefined) {
        await this.workerManager.removeContainer(worker.dockerContainerId).catch((error: unknown) => {
          this.logger.warn({ err: error, agentId: worker.agentId }, 'failed to remove idle worker for missing Agent');
          return false;
        });
        this.repositories.workerContainers.deleteForAgent(worker.agentId);
        this.closeHotWorkerForAgent(worker.agentId);
        continue;
      }

      const limits = resolveWorkerResourceLimits(agent.resourceLimits, this.config);
      const idleSinceMs = Date.parse(worker.idleSince);
      if (!Number.isFinite(idleSinceMs) || limits.containerIdleTtlSeconds <= 0 || idleSinceMs + limits.containerIdleTtlSeconds * 1000 <= now.getTime()) {
        this.closeHotWorkerForAgent(worker.agentId);
        try {
          await this.workerManager.removeWorkerForAgent(worker.agentId);
        } catch (error) {
          this.logger.warn({ err: error, agentId: worker.agentId }, 'failed to remove expired idle worker');
        }
      }
    }
  }

  private getActiveRunOrThrow(runId: string): RunRecord {
    const run = this.repositories.runs.getById(runId);
    if (run === undefined) {
      throw new Error(`Run not found: ${runId}`);
    }

    if (!isActiveRun(run)) {
      throw new Error(`Run is no longer active: ${runId}`);
    }

    return run;
  }

  private getAgentOrThrow(agentId: string): AgentRecord {
    const agent = this.repositories.agents.getById(agentId);
    if (agent === undefined) {
      throw new Error(`Agent not found: ${agentId}`);
    }

    return agent;
  }

  private throwIfStopped(context: ActiveRunContext, options: { readonly allowFinalizationTimeout?: boolean } = {}): void {
    const current = this.repositories.runs.getById(context.runId);
    if (context.cancelled || current?.status === 'CANCELLED') {
      throw new CancelledRunError(context.runId);
    }

    if (current?.status === 'ERROR' && current.statusReason === RUN_TIMEOUT_CODE) {
      throw new TimeoutRunError(context.runId);
    }

    if (context.timedOut) {
      if (options.allowFinalizationTimeout === true && context.timeoutDuringFinalization && (current === undefined || isActiveRun(current))) {
        return;
      }
      throw new TimeoutRunError(context.runId);
    }
  }

  private currentRunStatus(runId: string): RunStatus | undefined {
    return this.repositories.runs.getById(runId)?.status;
  }
}

class CancelledRunError extends Error {
  constructor(readonly runId: string) {
    super(`Run was cancelled: ${runId}`);
    this.name = 'CancelledRunError';
  }
}

class TimeoutRunError extends Error {
  constructor(readonly runId: string) {
    super(`Run timed out: ${runId}`);
    this.name = 'TimeoutRunError';
  }
}

interface RunArtifactObserverOptions {
  readonly config: AppConfig;
  readonly repositories: PersistenceRepositories;
  readonly eventSink: EventSink;
  readonly logger: Logger;
  readonly agentId: string;
  readonly runId: string;
  readonly paths: ControlFilePaths;
  readonly pollIntervalMs: number;
  readonly onFinalizationStarted?: () => void;
}

class RunArtifactObserver {
  private readonly config: AppConfig;
  private readonly repositories: PersistenceRepositories;
  private readonly eventSink: EventSink;
  private readonly logger: Logger;
  private readonly agentId: string;
  private readonly runId: string;
  private readonly paths: ControlFilePaths;
  private readonly tailer: LifecycleEventFileTailer;
  private readonly pollIntervalMs: number;
  private readonly onFinalizationStarted: (() => void) | undefined;
  private timer: NodeJS.Timeout | undefined;
  private polling = false;
  private branchSeen = false;
  private setupSeen = false;
  private finalizationSeen = false;
  private finalizationStarted = false;
  private errorSeen = false;

  constructor(options: RunArtifactObserverOptions) {
    this.config = options.config;
    this.repositories = options.repositories;
    this.eventSink = options.eventSink;
    this.logger = options.logger;
    this.agentId = options.agentId;
    this.runId = options.runId;
    this.paths = options.paths;
    this.pollIntervalMs = options.pollIntervalMs;
    this.onFinalizationStarted = options.onFinalizationStarted;
    this.tailer = new LifecycleEventFileTailer({ filePath: options.paths.lifecycleEventsJsonl, pollIntervalMs: options.pollIntervalMs });
  }

  start(): void {
    if (this.timer !== undefined) {
      return;
    }

    this.timer = setInterval(() => {
      void this.flush().catch((error: unknown) => {
        this.logger.warn({ err: error, runId: this.runId }, 'failed to poll lifecycle artifacts');
      });
    }, this.pollIntervalMs);
  }

  stop(): void {
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  hasTerminalArtifact(): boolean {
    return this.finalizationSeen || this.errorSeen;
  }

  hasFinalizationStarted(): boolean {
    if (this.finalizationSeen || this.finalizationStarted) {
      return true;
    }

    if (existsSync(path.join(this.paths.runDirectory, 'finalization.json'))) {
      this.markFinalizationStarted();
      return true;
    }

    try {
      const raw = readFileSync(this.paths.lifecycleEventsJsonl, 'utf8');
      for (const line of raw.split('\n')) {
        const trimmed = line.trim();
        if (trimmed.length === 0) {
          continue;
        }
        const parsed = JSON.parse(trimmed) as unknown;
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) && (parsed as Record<string, unknown>).phase === 'git_finalization') {
          this.markFinalizationStarted();
          return true;
        }
      }
    } catch {
      // Best-effort synchronous finalization detection for cancellation races.
    }

    return false;
  }

  async flush(): Promise<void> {
    if (this.polling) {
      return;
    }

    this.polling = true;
    try {
      await this.pollLifecycleEvents();
      await this.pollBranch();
      await this.pollSetup();
      await this.pollFinalization();
      await this.pollError();
    } finally {
      this.polling = false;
    }
  }

  async waitForTerminalArtifact(timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() <= deadline) {
      await this.flush();
      if (this.finalizationSeen || this.errorSeen) {
        return;
      }
      await sleep(Math.min(100, Math.max(1, deadline - Date.now())));
    }
  }

  private markFinalizationStarted(): void {
    if (this.finalizationStarted) {
      return;
    }

    this.finalizationStarted = true;
    this.onFinalizationStarted?.();
  }

  private async pollLifecycleEvents(): Promise<void> {
    const events = await this.tailer.poll();
    for (const event of events) {
      if (event.runId !== undefined && event.runId !== this.runId) {
        continue;
      }

      if (event.phase === 'git_finalization') {
        this.markFinalizationStarted();
      }

      if (this.config.debugRawPiEvents) {
        this.repositories.rawPiEvents.append({ runId: this.runId, source: 'lifecycle', event });
      }

      if (this.runIsTerminal()) {
        return;
      }

      this.eventSink.appendStatus(this.runId, lifecycleStatusEvent(event));
    }
  }

  private async pollBranch(): Promise<void> {
    if (this.branchSeen) {
      return;
    }

    const branch = await readJsonIfExists<BranchMetadataFile>(path.join(this.paths.runDirectory, 'branch.json'));
    if (branch === undefined || branch.runId !== this.runId || typeof branch.branchName !== 'string') {
      return;
    }

    this.branchSeen = true;
    const existingAgent = this.repositories.agents.getById(this.agentId);
    if (existingAgent !== undefined) {
      this.repositories.agents.updateGitMetadata(this.agentId, {
        branchName: branch.branchName,
        branchIsExplicit: typeof branch.explicit === 'boolean' ? branch.explicit : existingAgent.branchIsExplicit,
        baseCommit: typeof branch.baseCommit === 'string' ? branch.baseCommit : existingAgent.baseCommit,
        resolvedStartingRef: typeof branch.startingRef === 'string' ? branch.startingRef : existingAgent.resolvedStartingRef,
      });
    }
    this.updateActiveRun({ branchMetadata: sanitizeBranchMetadata(branch, existingAgent) });
  }

  private async pollSetup(): Promise<void> {
    if (this.setupSeen) {
      return;
    }

    const setup = await readJsonIfExists<SetupResultFile>(path.join(this.paths.runDirectory, 'setup.json'));
    if (setup === undefined || setup.runId !== this.runId) {
      return;
    }

    this.setupSeen = true;
    if (setup.success === false && !this.errorSeen && !this.runIsTerminal()) {
      this.eventSink.appendError(this.runId, {
        code: setup.killed === true ? 'setup_timeout' : 'setup_failed',
        message: setup.killed === true ? 'Setup command was killed before completion' : 'Setup command failed',
        phase: 'setup',
        retryable: false,
      });
    }
  }

  private async pollFinalization(): Promise<void> {
    if (this.finalizationSeen) {
      return;
    }

    const finalization = await readJsonIfExists<FinalizationResultFile>(path.join(this.paths.runDirectory, 'finalization.json'));
    if (finalization === undefined || finalization.runId !== this.runId) {
      return;
    }

    this.finalizationSeen = true;
    this.markFinalizationStarted();
    this.updateAgentLineageFromFinalization(finalization);
    this.updateActiveRun({ finalization: sanitizeFinalization(finalization) });
    if (finalization.success === false && !this.errorSeen && !this.runIsTerminal()) {
      this.eventSink.appendError(this.runId, finalizationErrorFor(finalization) ?? {
        code: 'git_finalization_failed',
        message: 'Git finalization failed',
        phase: 'git_finalization',
        retryable: true,
      });
    }
  }

  private async pollError(): Promise<void> {
    if (this.errorSeen) {
      return;
    }

    const error = await readJsonIfExists<LifecycleErrorFile>(path.join(this.paths.runDirectory, 'error.json'));
    if (error === undefined || error.runId !== this.runId) {
      return;
    }

    this.errorSeen = true;
    const publicError = publicLifecycleError(error);
    this.updateActiveRun({ error: publicError });
    if (!this.runIsTerminal() && !this.eventSink.hasEvent(this.runId, 'error')) {
      this.eventSink.appendError(this.runId, publicError);
    }
  }

  private runIsTerminal(): boolean {
    const run = this.repositories.runs.getById(this.runId);
    return run === undefined || isTerminalRun(run);
  }

  private updateAgentLineageFromFinalization(finalization: FinalizationResultFile): void {
    const existingAgent = this.repositories.agents.getById(this.agentId);
    if (existingAgent === undefined) {
      return;
    }

    const branchName = stringOrUndefined(finalization.branchName) ?? existingAgent.branchName;
    const baseCommit = stringOrUndefined(finalization.baseCommit) ?? existingAgent.baseCommit;
    if (branchName === existingAgent.branchName && baseCommit === existingAgent.baseCommit) {
      return;
    }

    this.repositories.agents.updateGitMetadata(this.agentId, {
      branchName,
      baseCommit,
      resolvedStartingRef: existingAgent.resolvedStartingRef,
      branchIsExplicit: existingAgent.branchIsExplicit,
    });
  }

  private updateActiveRun(input: { readonly branchMetadata?: unknown; readonly finalization?: unknown; readonly error?: unknown }): void {
    const run = this.repositories.runs.getById(this.runId);
    if (run === undefined || !isActiveRun(run)) {
      return;
    }

    this.repositories.runs.updateStatus(this.runId, {
      status: run.status,
      branchMetadata: input.branchMetadata,
      finalization: input.finalization,
      error: input.error,
    });
  }

}

class StubRunOrchestrator implements RunOrchestrator {
  private readonly repositories: PersistenceRepositories;
  private readonly logger: Logger;
  private readonly creatingDelayMs: number;
  private readonly runningDelayMs: number;
  private readonly scheduledRuns = new Map<string, ScheduledRun>();
  private closed = false;

  constructor(options: StubRunOrchestratorOptions) {
    this.repositories = options.repositories;
    this.logger = options.logger;
    this.creatingDelayMs = options.creatingDelayMs ?? DEFAULT_CREATING_DELAY_MS;
    this.runningDelayMs = options.runningDelayMs ?? DEFAULT_RUNNING_DELAY_MS;
  }

  startRun(runId: string): void {
    if (this.closed) {
      return;
    }

    const run = this.repositories.runs.getById(runId);
    if (run === undefined) {
      return;
    }

    this.appendEvent(runId, 'status', { status: run.status, phase: 'queued' });
    const scheduledRun = this.registerRun(run);
    this.schedule(runId, scheduledRun, this.creatingDelayMs, () => {
      this.promoteToRunning(runId);
    });
  }

  cancelRun(runId: string): CancelRunResult {
    const run = this.repositories.runs.getById(runId);
    if (run === undefined) {
      return { kind: 'not_found' };
    }

    if (!isActiveRun(run)) {
      return { kind: 'not_cancellable', run, reason: 'terminal' };
    }

    this.clearRunTimers(runId);
    const finishedAt = new Date().toISOString();
    const cancelled = this.repositories.runs.updateStatus(runId, {
      status: 'CANCELLED',
      statusReason: 'user_cancelled',
      finishedAt,
      result: {
        status: 'CANCELLED',
        statusReason: 'user_cancelled',
      },
    });

    if (cancelled === undefined) {
      return { kind: 'not_found' };
    }

    this.appendEvent(runId, 'status', { status: 'CANCELLED', phase: STUB_PHASE });
    this.appendEvent(runId, 'result', { status: 'CANCELLED', statusReason: 'user_cancelled' });
    this.appendEvent(runId, 'done', { runId, status: 'CANCELLED' });

    return { kind: 'cancelled', run: cancelled };
  }

  discardAgentRuns(agentId: string): void {
    for (const [runId, scheduledRun] of this.scheduledRuns.entries()) {
      if (scheduledRun.agentId === agentId) {
        this.clearRunTimers(runId);
      }
    }
  }

  close(): void {
    this.closed = true;
    for (const runId of this.scheduledRuns.keys()) {
      this.clearRunTimers(runId);
    }
  }

  private promoteToRunning(runId: string): void {
    if (this.closed) {
      return;
    }

    const run = this.repositories.runs.getById(runId);
    if (run === undefined || !isActiveRun(run)) {
      this.clearRunTimers(runId);
      return;
    }

    if (run.status === 'CREATING') {
      this.repositories.runs.updateStatus(runId, {
        status: 'RUNNING',
        startedAt: new Date().toISOString(),
      });
    }

    this.appendEvent(runId, 'status', { status: 'RUNNING', phase: STUB_PHASE });
    const scheduledRun = this.scheduledRuns.get(runId);
    if (scheduledRun === undefined) {
      return;
    }

    this.schedule(runId, scheduledRun, this.runningDelayMs, () => {
      this.finishRun(runId);
    });
  }

  private finishRun(runId: string): void {
    if (this.closed) {
      return;
    }

    const run = this.repositories.runs.getById(runId);
    if (run === undefined || !isActiveRun(run)) {
      this.clearRunTimers(runId);
      return;
    }

    const finishedAt = new Date().toISOString();
    const result = {
      status: 'FINISHED',
      noChanges: true,
      message: 'Stub runner completed without Docker execution',
    };
    const finalAssistantText = 'Stub runner completed the Run without starting a worker.';

    const finished = this.repositories.runs.updateStatus(runId, {
      status: 'FINISHED',
      finishedAt,
      result,
      finalAssistantText,
      finalization: { noChanges: true, source: 'stub' },
    });

    if (finished === undefined) {
      this.clearRunTimers(runId);
      return;
    }

    this.appendEvent(runId, 'assistant', { text: finalAssistantText });
    this.appendEvent(runId, 'status', { status: 'FINISHED', phase: STUB_PHASE });
    this.appendEvent(runId, 'result', result);
    this.appendEvent(runId, 'done', { runId, status: 'FINISHED' });
    this.clearRunTimers(runId);
  }

  private registerRun(run: RunRecord): ScheduledRun {
    this.clearRunTimers(run.id);
    const scheduledRun: ScheduledRun = { agentId: run.agentId, timers: new Set() };
    this.scheduledRuns.set(run.id, scheduledRun);
    return scheduledRun;
  }

  private schedule(runId: string, scheduledRun: ScheduledRun, delayMs: number, callback: () => void): void {
    const timer = setTimeout(() => {
      scheduledRun.timers.delete(timer);
      try {
        callback();
      } catch (error) {
        this.logger.error({ err: error, runId }, 'stub Run transition failed');
      }
    }, delayMs);

    scheduledRun.timers.add(timer);
  }

  private clearRunTimers(runId: string): void {
    const scheduledRun = this.scheduledRuns.get(runId);
    if (scheduledRun === undefined) {
      return;
    }

    for (const timer of scheduledRun.timers) {
      clearTimeout(timer);
    }

    this.scheduledRuns.delete(runId);
  }

  private appendEvent(runId: string, eventName: 'status' | 'assistant' | 'result' | 'done', data: unknown): void {
    try {
      this.repositories.runEvents.append({ runId, eventName, data });
    } catch (error) {
      this.logger.warn({ err: error, runId, eventName }, 'failed to append stub Run event');
    }
  }
}

async function readRunArtifacts(paths: ControlFilePaths): Promise<RunArtifacts> {
  const [branch, setup, finalization, error] = await Promise.all([
    readJsonIfExists<BranchMetadataFile>(path.join(paths.runDirectory, 'branch.json')),
    readJsonIfExists<SetupResultFile>(path.join(paths.runDirectory, 'setup.json')),
    readJsonIfExists<FinalizationResultFile>(path.join(paths.runDirectory, 'finalization.json')),
    readJsonIfExists<LifecycleErrorFile>(path.join(paths.runDirectory, 'error.json')),
  ]);

  return { branch, setup, finalization, error };
}

async function readJsonIfExists<T>(filePath: string): Promise<T | undefined> {
  let raw: string;
  try {
    raw = await fs.readFile(filePath, 'utf8');
  } catch (error) {
    if (isNodeErrorWithCode(error, 'ENOENT')) {
      return undefined;
    }
    throw error;
  }

  return JSON.parse(raw) as T;
}

function isFirstRun(agent: AgentRecord): boolean {
  return agent.resolvedStartingRef === undefined || agent.baseCommit === undefined || agent.activeSessionPath === undefined;
}

function isActiveRun(run: RunRecord): boolean {
  return run.status === 'CREATING' || run.status === 'RUNNING';
}

function isTerminalRun(run: RunRecord): boolean {
  return run.status === 'FINISHED' || run.status === 'ERROR' || run.status === 'CANCELLED';
}

function remainingTimeoutMs(deadlineAt: Date): number {
  return Math.max(1, deadlineAt.getTime() - Date.now());
}

function runTimeoutPublicError(duringFinalization: boolean, gitStateUncertain: boolean): PublicRunError {
  if (duringFinalization) {
    return {
      code: RUN_TIMEOUT_CODE,
      message: gitStateUncertain
        ? 'Run timed out during Git finalization; Git state may be uncertain'
        : 'Run timed out during Git finalization',
      phase: 'git_finalization',
      retryable: true,
    };
  }

  return {
    code: RUN_TIMEOUT_CODE,
    message: 'Run timed out before Git finalization completed',
    phase: 'agent',
    retryable: true,
  };
}

function buildTimeoutResult(
  error: PublicRunError,
  terminal: BuiltTerminalRunResult | undefined,
  gitStateUncertain: boolean,
): TerminalResultEventData {
  const terminalResult = recordOrUndefined(terminal?.result);
  const finalization = recordOrUndefined(terminal?.finalization);
  const branch = recordOrUndefined(terminal?.branchMetadata);
  const records = [terminalResult, finalization, branch];

  return compactObject({
    status: 'ERROR',
    statusReason: RUN_TIMEOUT_CODE,
    error,
    branch,
    finalization,
    branchName: firstStringFromRecords(records, ['branchName']),
    noChanges: firstBooleanFromRecords(records, ['noChanges']),
    commitSha: firstStringFromRecords(records, ['commitSha']),
    pushed: firstBooleanFromRecords(records, ['pushed']),
    remote: firstStringFromRecords(records, ['remote']),
    headCommit: firstStringFromRecords(records, ['headCommit']),
    baseCommit: firstStringFromRecords(records, ['baseCommit']),
    finalAssistantText: terminal?.finalAssistantText,
    gitStateUncertain: gitStateUncertain ? true : undefined,
  }) as TerminalResultEventData;
}

function publicLifecycleError(error: LifecycleErrorFile): PublicRunError {
  return {
    code: normalizeOptionalString(error.code) ?? 'lifecycle_error',
    message: normalizeOptionalString(error.message) ?? 'Pi lifecycle failed',
    phase: normalizeOptionalString(error.phase),
    retryable: error.retryable === true,
  };
}

function setupErrorFor(setup: SetupResultFile | undefined): PublicRunError | undefined {
  if (setup === undefined || setup.success !== false) {
    return undefined;
  }

  return {
    code: setup.killed === true ? 'setup_timeout' : 'setup_failed',
    message: setup.killed === true ? 'Setup command was killed before completion' : 'Setup command failed',
    phase: 'setup',
    retryable: false,
  };
}

function finalizationErrorFor(finalization: FinalizationResultFile | undefined): PublicRunError | undefined {
  if (finalization === undefined || finalization.success !== false) {
    return undefined;
  }

  if (finalization.error !== undefined) {
    return publicLifecycleError(finalization.error);
  }

  return {
    code: 'git_finalization_failed',
    message: 'Git finalization failed',
    phase: 'git_finalization',
    retryable: true,
  };
}

function publicErrorFromUnknown(error: unknown): PublicRunError {
  if (error instanceof CancelledRunError) {
    return { code: 'user_cancelled', message: 'Run was cancelled', phase: 'agent', retryable: false };
  }

  if (error instanceof TimeoutRunError) {
    return { code: RUN_TIMEOUT_CODE, message: 'Run timed out', phase: 'agent', retryable: true };
  }

  if (error instanceof WorkerManagerError) {
    return publicErrorFromPayload(error.payload);
  }

  if (error instanceof GitWorkspaceError) {
    return publicErrorFromPayload(error.payload);
  }

  if (isPiRpcError(error)) {
    return publicErrorFromPayload(error.payload);
  }

  if (error instanceof Error) {
    return {
      code: 'run_execution_failed',
      message: error.message,
      phase: 'agent',
      retryable: true,
    };
  }

  return {
    code: 'run_execution_failed',
    message: 'Run execution failed',
    phase: 'agent',
    retryable: true,
  };
}

function publicErrorFromPayload(payload: { readonly code?: unknown; readonly message?: unknown; readonly phase?: unknown; readonly retryable?: unknown }): PublicRunError {
  return {
    code: typeof payload.code === 'string' ? payload.code : 'run_execution_failed',
    message: typeof payload.message === 'string' ? payload.message : 'Run execution failed',
    phase: typeof payload.phase === 'string' ? payload.phase : undefined,
    retryable: payload.retryable === true,
  };
}

function publicErrorFromTerminalResult(terminal: BuiltTerminalRunResult): PublicRunError {
  return {
    code: terminal.statusReason ?? 'run_error',
    message: 'Run failed',
    phase: 'agent',
    retryable: true,
  };
}

function publicErrorFromPersistedRun(run: RunRecord): PublicRunError {
  const persistedError = recordOrUndefined(run.error);
  if (persistedError !== undefined) {
    return publicErrorFromPayload(persistedError);
  }

  return {
    code: run.statusReason ?? 'run_error',
    message: run.statusReason === 'control_plane_restarted' ? 'Run was active when the control plane restarted' : 'Run failed',
    phase: run.statusReason === 'control_plane_restarted' ? 'control_plane' : 'agent',
    retryable: true,
  };
}

function shouldRemoveWorkerAfterError(error: PublicRunError): boolean {
  return (
    error.phase === 'worker' ||
    error.phase === 'git_clone' ||
    error.phase === 'git_checkout' ||
    error.phase === 'rpc' ||
    error.phase === 'session' ||
    error.phase === 'branch_preparation' ||
    error.phase === 'setup'
  );
}

function lifecycleStatusEvent(event: LifecycleEventRecord): { readonly status: string; readonly phase?: string; readonly message?: string; readonly level?: string; readonly timestamp?: string } {
  return {
    status: 'RUNNING',
    phase: typeof event.phase === 'string' ? event.phase : undefined,
    message: typeof event.message === 'string' ? event.message : undefined,
    level: typeof event.level === 'string' ? event.level : undefined,
    timestamp: typeof event.ts === 'string' ? event.ts : undefined,
  };
}

function sanitizeBranchMetadata(branch: BranchMetadataFile | undefined, agent: AgentRecord | undefined): Record<string, unknown> | undefined {
  const branchName = stringOrUndefined(branch?.branchName) ?? agent?.branchName;
  if (branchName === undefined) {
    return undefined;
  }

  return compactObject({
    branchName,
    isExplicit: typeof branch?.explicit === 'boolean' ? branch.explicit : agent?.branchIsExplicit,
    generated: booleanOrUndefined(branch?.generated),
    baseCommit: stringOrUndefined(branch?.baseCommit) ?? agent?.baseCommit,
    startingRef: stringOrUndefined(branch?.startingRef) ?? agent?.resolvedStartingRef ?? agent?.startingRef,
    headCommit: stringOrUndefined(branch?.headCommit),
  });
}

function sanitizeFinalization(finalization: FinalizationResultFile | undefined): Record<string, unknown> | undefined {
  if (finalization === undefined) {
    return undefined;
  }

  return compactObject({
    success: booleanOrUndefined(finalization.success),
    noChanges: booleanOrUndefined(finalization.noChanges),
    branchName: stringOrUndefined(finalization.branchName),
    baseCommit: stringOrUndefined(finalization.baseCommit),
    headCommit: stringOrUndefined(finalization.headCommit),
    commitSha: stringOrUndefined(finalization.commitSha),
    commitMessage: stringOrUndefined(finalization.commitMessage),
    pushed: booleanOrUndefined(finalization.pushed),
    remote: stringOrUndefined(finalization.remote),
    error: finalization.error === undefined ? undefined : publicLifecycleError(finalization.error),
  });
}

function extractFinalAssistantTextFromState(state: PiRpcState | undefined): string | undefined {
  if (state === undefined) {
    return undefined;
  }

  const direct = firstStringFromRecord(state, ['finalAssistantText', 'lastAssistantText', 'assistantText']);
  if (direct !== undefined) {
    return direct;
  }

  const messages = state.messages;
  if (!Array.isArray(messages)) {
    return undefined;
  }

  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message === null || typeof message !== 'object' || Array.isArray(message)) {
      continue;
    }

    const record = message as Record<string, unknown>;
    const role = firstStringFromRecord(record, ['role', 'type', 'speaker']);
    if (role !== undefined && !role.toLowerCase().includes('assistant')) {
      continue;
    }

    const content = firstStringFromRecord(record, ['content', 'text', 'message']);
    if (content !== undefined) {
      return content;
    }
  }

  return undefined;
}

function textFromEventData(data: unknown): string | undefined {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    return undefined;
  }

  return stringOrUndefined((data as Record<string, unknown>).text);
}

function firstStringFromRecords(records: readonly (Record<string, unknown> | undefined)[], names: readonly string[]): string | undefined {
  for (const record of records) {
    if (record === undefined) {
      continue;
    }

    const value = firstStringFromRecord(record, names);
    if (value !== undefined) {
      return value;
    }
  }

  return undefined;
}

function firstBooleanFromRecords(records: readonly (Record<string, unknown> | undefined)[], names: readonly string[]): boolean | undefined {
  for (const record of records) {
    if (record === undefined) {
      continue;
    }

    for (const name of names) {
      const value = booleanOrUndefined(record[name]);
      if (value !== undefined) {
        return value;
      }
    }
  }

  return undefined;
}

function firstStringFromRecord(record: Record<string, unknown>, names: readonly string[]): string | undefined {
  for (const name of names) {
    const value = stringOrUndefined(record[name]);
    if (value !== undefined) {
      return value;
    }
  }

  return undefined;
}

function recordOrUndefined(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }

  return value as Record<string, unknown>;
}

function normalizeOptionalString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }

  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function booleanOrUndefined(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function compactObject(input: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined));
}

function isPiRpcError(error: unknown): error is PiRpcError {
  return error instanceof Error && error.name === 'PiRpcError' && typeof (error as { readonly payload?: unknown }).payload === 'object';
}

function isNodeErrorWithCode(error: unknown, code: string): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === code;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
