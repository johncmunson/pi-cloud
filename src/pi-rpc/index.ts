import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { Writable } from 'node:stream';

import type { Logger } from 'pino';

import type { AppConfig } from '../config/index.js';
import { buildGitAuthEnvironment, createSecretRedactor, type GitAuthTokenSource } from '../git/index.js';
import {
  agentDataPaths,
  type AgentRecord,
  type PersistenceRepositories,
  type RunRecord,
} from '../persistence/index.js';
import {
  WORKER_CONTROL_MOUNT_PATH,
  WORKER_GIT_ASKPASS_PATH,
  WORKER_HOME,
  WORKER_REPO_PATH,
  WORKER_SESSION_MOUNT_PATH,
  WORKER_USER,
  type DockerWorkerManager,
  type WorkerAttachedExecProcess,
  type WorkerProbeResult,
} from '../workers/index.js';

export const PI_RPC_LIFECYCLE_PROTOCOL_VERSION = 1;
export const PI_RPC_DEFAULT_COMMAND_TIMEOUT_MS = 30_000;
export const PI_RPC_DEFAULT_HANDSHAKE_TIMEOUT_MS = 5_000;
export const PI_RPC_DEFAULT_HANDSHAKE_POLL_INTERVAL_MS = 100;
export const PI_RPC_DEFAULT_STDERR_MAX_BYTES = 64 * 1024;
export const LIFECYCLE_HANDSHAKE_FILE_NAME = 'lifecycle-loaded.json';

export type PiRpcErrorCode =
  | 'rpc_process_start_failed'
  | 'rpc_process_closed'
  | 'rpc_command_failed'
  | 'rpc_command_timeout'
  | 'rpc_malformed_record'
  | 'rpc_session_path_missing'
  | 'rpc_session_path_invalid'
  | 'rpc_session_switch_cancelled'
  | 'worker_missing_lifecycle_extension';

export type PiRpcErrorPhase = 'rpc' | 'worker' | 'session';

export interface PiRpcErrorPayload {
  readonly code: PiRpcErrorCode;
  readonly message: string;
  readonly phase: PiRpcErrorPhase;
  readonly retryable: boolean;
  readonly details?: unknown;
}

export class PiRpcError extends Error {
  readonly payload: PiRpcErrorPayload;

  constructor(payload: PiRpcErrorPayload) {
    super(payload.message);
    this.name = 'PiRpcError';
    this.payload = payload;
  }
}

export class JsonlParseError extends Error {
  constructor(
    message: string,
    readonly line: string,
    readonly lineNumber: number,
  ) {
    super(message);
    this.name = 'JsonlParseError';
  }
}

export interface PiRpcBoundary {
  readonly module: 'pi-rpc';
}

export interface PiRpcState {
  readonly model?: unknown;
  readonly thinkingLevel?: string;
  readonly isStreaming?: boolean;
  readonly isCompacting?: boolean;
  readonly steeringMode?: string;
  readonly followUpMode?: string;
  readonly sessionFile?: string;
  readonly sessionId?: string;
  readonly sessionName?: string;
  readonly messageCount?: number;
  readonly pendingMessageCount?: number;
  readonly [key: string]: unknown;
}

export interface PiRpcResponse<TData = unknown> {
  readonly id?: string;
  readonly type: 'response';
  readonly command: string;
  readonly success: boolean;
  readonly data?: TData;
  readonly error?: string;
}

export interface PiRpcLastAssistantTextResponse {
  readonly text?: string | null;
  readonly [key: string]: unknown;
}

export interface PiRpcCommandOptions {
  readonly timeoutMs?: number;
}

export interface PiRpcClient {
  readonly bootId: string;
  readonly stderr: BoundedTailBuffer;
  readonly closed: boolean;
  sendCommand<TData = unknown>(command: PiRpcCommand, options?: PiRpcCommandOptions): Promise<PiRpcResponse<TData>>;
  sendPrompt(message: string, options?: PiRpcCommandOptions): Promise<void>;
  getState(options?: PiRpcCommandOptions): Promise<PiRpcState>;
  getLastAssistantText(options?: PiRpcCommandOptions): Promise<string | undefined>;
  switchSession(sessionPath: string, options?: PiRpcCommandOptions): Promise<PiRpcSwitchSessionResult>;
  abort(options?: PiRpcCommandOptions): Promise<void>;
  healthCheck(options?: PiRpcCommandOptions): Promise<PiRpcState>;
  waitForExit(): Promise<PiRpcExitResult>;
  close(): void;
}

export interface PiRpcCommand {
  readonly type: string;
  readonly [key: string]: unknown;
}

export interface PiRpcSwitchSessionResult {
  readonly cancelled?: boolean;
  readonly [key: string]: unknown;
}

export interface PiRpcExitResult {
  readonly exitCode: number | null;
  readonly running: boolean;
  readonly stderr: string;
  readonly stderrTruncated: boolean;
}

export interface PiRpcEnvironment {
  readonly env: Readonly<Record<string, string>>;
  readonly redactedEnv: Readonly<Record<string, string>>;
  readonly gitAuthTokenSource: GitAuthTokenSource;
  redact(input: string): string;
}

export interface LifecycleHandshake {
  readonly bootId: string;
  readonly protocolVersion: number;
  readonly extensionVersion?: string;
  readonly cwd: string;
  readonly [key: string]: unknown;
}

export interface WaitForLifecycleHandshakeOptions {
  readonly dataDir: string;
  readonly agentId: string;
  readonly bootId: string;
  readonly timeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly expectedCwd?: string;
  readonly expectedProtocolVersion?: number;
}

export interface PiRpcProcessManagerOptions {
  readonly config: AppConfig;
  readonly repositories: PersistenceRepositories;
  readonly workerManager: DockerWorkerManager;
  readonly logger?: Logger;
}

export interface StartPiRpcProcessInput {
  readonly agent: AgentRecord;
  readonly run?: RunRecord;
  readonly workerContainerId: string;
  readonly bootId?: string;
  readonly verifyLifecycleHandshake?: boolean;
  readonly resumeFromActiveSession?: boolean;
  readonly handshakeTimeoutMs?: number;
  readonly commandTimeoutMs?: number;
  readonly stderrMaxBytes?: number;
  readonly persistRawEvents?: boolean;
  readonly onEvent?: (event: Record<string, unknown>) => void;
  readonly onProtocolError?: (error: unknown) => void;
}

export interface StartedPiRpcProcess {
  readonly client: PiRpcClient;
  readonly bootId: string;
  readonly handshake?: LifecycleHandshake;
  readonly environment: PiRpcEnvironment;
}

export interface PiRpcProcessManager {
  startPiRpcProcess(input: StartPiRpcProcessInput): Promise<StartedPiRpcProcess>;
}

export interface HotPiWorkerHealthProbeInput {
  readonly workerManager: DockerWorkerManager;
  readonly workerContainerId: string;
  readonly client: PiRpcClient;
  readonly timeoutMs?: number;
}

export interface HotPiWorkerHealthProbeResult {
  readonly healthy: boolean;
  readonly container: WorkerProbeResult;
  readonly rpc?: {
    readonly healthy: boolean;
    readonly state?: PiRpcState;
    readonly error?: unknown;
  };
}

interface PendingCommand {
  readonly commandType: string;
  readonly resolve: (response: PiRpcResponse<unknown>) => void;
  readonly reject: (error: unknown) => void;
  readonly timeout: NodeJS.Timeout;
}

interface DockerPiRpcProcessOptions {
  readonly attachedExec: WorkerAttachedExecProcess;
  readonly bootId: string;
  readonly defaultTimeoutMs: number;
  readonly stderrMaxBytes: number;
  readonly redact: (input: string) => string;
  readonly onEvent?: (event: Record<string, unknown>) => void;
  readonly onProtocolError?: (error: unknown) => void;
  readonly onRawStdoutRecord?: (record: Record<string, unknown>) => void;
}

export function createPiRpcBoundary(): PiRpcBoundary {
  return { module: 'pi-rpc' };
}

export function createPiRpcProcessManager(options: PiRpcProcessManagerOptions): PiRpcProcessManager {
  return new DockerPiRpcProcessManager(options);
}

export function createWorkerBootId(): string {
  return `boot-${crypto.randomUUID()}`;
}

export function buildPiRpcCommand(agent: AgentRecord): readonly string[] {
  return ['pi', '--mode', 'rpc', '--approve', '--session-dir', WORKER_SESSION_MOUNT_PATH, '--model', agent.model];
}

export function buildPiRpcEnvironment(input: {
  readonly config: AppConfig;
  readonly repositories: PersistenceRepositories;
  readonly agent: AgentRecord;
  readonly run?: RunRecord;
  readonly bootId: string;
}): PiRpcEnvironment {
  const agentEnvVars = input.repositories.envVars.decryptForAgent(input.agent.id);
  const gitAuth = buildGitAuthEnvironment({
    agentEnvVars,
    serverGithubToken: input.config.githubToken,
    askPassPath: WORKER_GIT_ASKPASS_PATH,
  });
  const redact = createSecretRedactor([...Object.values(agentEnvVars), input.config.githubToken]);
  const env: Record<string, string> = {
    ...agentEnvVars,
    ...gitAuth.env,
    HOME: WORKER_HOME,
    PI_CLOUD_AGENT_ID: input.agent.id,
    ...(input.run === undefined ? {} : { PI_CLOUD_RUN_ID: input.run.id }),
    PI_CLOUD_WORKER_BOOT_ID: input.bootId,
    PI_CLOUD_CONTROL_DIR: WORKER_CONTROL_MOUNT_PATH,
    PI_CLOUD_SESSION_DIR: WORKER_SESSION_MOUNT_PATH,
    PI_CLOUD_REPO_DIR: WORKER_REPO_PATH,
    PI_CLOUD_GIT_AUTHOR_NAME: input.config.gitAuthorName,
    PI_CLOUD_GIT_AUTHOR_EMAIL: input.config.gitAuthorEmail,
  };

  return {
    env,
    redactedEnv: Object.fromEntries(Object.entries(env).map(([name, value]) => [name, redactEnvValue(name, value, redact)])),
    gitAuthTokenSource: gitAuth.tokenSource,
    redact,
  };
}

export async function clearLifecycleHandshake(dataDir: string, agentId: string): Promise<void> {
  await fs.rm(lifecycleHandshakePath(dataDir, agentId), { force: true });
}

export function lifecycleHandshakePath(dataDir: string, agentId: string): string {
  return path.join(agentDataPaths(dataDir, agentId).control, LIFECYCLE_HANDSHAKE_FILE_NAME);
}

export async function waitForLifecycleHandshake(options: WaitForLifecycleHandshakeOptions): Promise<LifecycleHandshake> {
  const timeoutMs = options.timeoutMs ?? PI_RPC_DEFAULT_HANDSHAKE_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? PI_RPC_DEFAULT_HANDSHAKE_POLL_INTERVAL_MS;
  const expectedProtocolVersion = options.expectedProtocolVersion ?? PI_RPC_LIFECYCLE_PROTOCOL_VERSION;
  const expectedCwd = options.expectedCwd ?? WORKER_REPO_PATH;
  const filePath = lifecycleHandshakePath(options.dataDir, options.agentId);
  const deadline = Date.now() + timeoutMs;
  let lastObserved: unknown;

  while (Date.now() <= deadline) {
    const handshake = await readLifecycleHandshakeFile(filePath);
    if (handshake !== undefined) {
      lastObserved = handshake;
      if (
        handshake.bootId === options.bootId &&
        handshake.protocolVersion === expectedProtocolVersion &&
        handshake.cwd === expectedCwd
      ) {
        return handshake;
      }
    }

    await sleep(Math.min(pollIntervalMs, Math.max(0, deadline - Date.now())));
  }

  throw new PiRpcError({
    code: 'worker_missing_lifecycle_extension',
    message: 'Worker lifecycle extension did not write a matching startup handshake',
    phase: 'worker',
    retryable: false,
    details: {
      filePath,
      expected: {
        bootId: options.bootId,
        protocolVersion: expectedProtocolVersion,
        cwd: expectedCwd,
      },
      observed: lastObserved,
    },
  });
}

export function normalizeWorkerSessionPath(sessionFile: string, sessionRoot = WORKER_SESSION_MOUNT_PATH): string {
  if (sessionFile.trim().length === 0) {
    throw sessionPathError('Session file path is empty', { sessionFile });
  }

  if (!path.posix.isAbsolute(sessionFile)) {
    throw sessionPathError('Session file path must be absolute inside the worker', { sessionFile, sessionRoot });
  }

  const normalizedRoot = path.posix.normalize(sessionRoot);
  const normalizedSessionFile = path.posix.normalize(sessionFile);
  if (normalizedSessionFile === normalizedRoot || !normalizedSessionFile.startsWith(`${normalizedRoot}/`)) {
    throw sessionPathError('Session file path is outside the Agent session root', {
      sessionFile,
      sessionRoot,
      normalizedSessionFile,
    });
  }

  return path.posix.relative(normalizedRoot, normalizedSessionFile);
}

export function workerSessionPathFromRelative(relativePath: string, sessionRoot = WORKER_SESSION_MOUNT_PATH): string {
  if (relativePath.trim().length === 0 || path.posix.isAbsolute(relativePath)) {
    throw sessionPathError('Persisted session path must be a non-empty relative path', { relativePath });
  }

  const normalized = path.posix.normalize(relativePath);
  if (normalized === '.' || normalized.startsWith('../') || normalized === '..') {
    throw sessionPathError('Persisted session path escapes the Agent session root', { relativePath });
  }

  return path.posix.join(sessionRoot, normalized);
}

export async function persistActiveSessionPathFromState(
  repositories: PersistenceRepositories,
  agentId: string,
  state: PiRpcState,
): Promise<AgentRecord> {
  if (typeof state.sessionFile !== 'string' || state.sessionFile.length === 0) {
    throw new PiRpcError({
      code: 'rpc_session_path_missing',
      message: 'Pi RPC get_state did not include a persisted sessionFile',
      phase: 'session',
      retryable: false,
      details: { stateKeys: Object.keys(state) },
    });
  }

  const activeSessionPath = normalizeWorkerSessionPath(state.sessionFile);
  const updated = repositories.agents.updateActiveSessionPath(agentId, { activeSessionPath });
  if (updated === undefined) {
    throw new PiRpcError({
      code: 'rpc_session_path_missing',
      message: `Agent disappeared while persisting active Pi session path: ${agentId}`,
      phase: 'session',
      retryable: false,
    });
  }

  return updated;
}

export async function persistActiveSessionPath(
  repositories: PersistenceRepositories,
  agent: AgentRecord,
  client: PiRpcClient,
  options: PiRpcCommandOptions = {},
): Promise<AgentRecord> {
  const state = await client.getState(options);
  return persistActiveSessionPathFromState(repositories, agent.id, state);
}

export async function switchToPersistedSession(
  agent: AgentRecord,
  client: PiRpcClient,
  options: PiRpcCommandOptions = {},
): Promise<PiRpcSwitchSessionResult> {
  if (agent.activeSessionPath === undefined) {
    throw new PiRpcError({
      code: 'rpc_session_path_missing',
      message: 'Agent does not have an active Pi session path to resume',
      phase: 'session',
      retryable: false,
      details: { agentId: agent.id },
    });
  }

  const sessionPath = workerSessionPathFromRelative(agent.activeSessionPath);
  const result = await client.switchSession(sessionPath, options);
  if (result.cancelled === true) {
    throw new PiRpcError({
      code: 'rpc_session_switch_cancelled',
      message: 'Pi lifecycle extension cancelled session switching',
      phase: 'session',
      retryable: false,
      details: { agentId: agent.id, sessionPath: agent.activeSessionPath },
    });
  }

  return result;
}

export async function probeHotPiWorkerHealth(input: HotPiWorkerHealthProbeInput): Promise<HotPiWorkerHealthProbeResult> {
  const container = await input.workerManager.probeContainer(input.workerContainerId);
  if (!container.compatible) {
    return { healthy: false, container };
  }

  try {
    const state = await input.client.healthCheck({ timeoutMs: input.timeoutMs });
    return {
      healthy: true,
      container,
      rpc: { healthy: true, state },
    };
  } catch (error) {
    return {
      healthy: false,
      container,
      rpc: { healthy: false, error: publicErrorDetails(error) },
    };
  }
}

export class JsonlObjectParser {
  private readonly decoder = new StringDecoder('utf8');
  private buffer = '';
  private lineNumber = 0;

  push(chunk: Buffer | string): readonly Record<string, unknown>[] {
    const text = typeof chunk === 'string' ? chunk : this.decoder.write(chunk);
    return this.consume(text);
  }

  end(): readonly Record<string, unknown>[] {
    const text = this.decoder.end();
    const records = this.consume(text);
    if (this.buffer.length > 0) {
      const line = this.buffer.endsWith('\r') ? this.buffer.slice(0, -1) : this.buffer;
      this.buffer = '';
      throw new JsonlParseError('Unterminated JSONL record at end of stream', line, this.lineNumber + 1);
    }

    return records;
  }

  private consume(text: string): readonly Record<string, unknown>[] {
    this.buffer += text;
    const lines = this.buffer.split('\n');
    this.buffer = lines.pop() ?? '';

    const records: Record<string, unknown>[] = [];
    for (const rawLine of lines) {
      this.lineNumber += 1;
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      if (line.length === 0) {
        continue;
      }

      records.push(parseJsonlObjectLine(line, this.lineNumber));
    }

    return records;
  }
}

export class BoundedTailBuffer {
  private readonly chunks: Buffer[] = [];
  private bufferedBytes = 0;
  private inputBytes = 0;
  truncated = false;

  constructor(readonly maxBytes: number) {}

  append(chunk: Buffer | string): void {
    const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    this.inputBytes += incoming.length;
    if (this.maxBytes <= 0) {
      this.truncated = this.inputBytes > 0;
      return;
    }

    const kept = incoming.length > this.maxBytes ? incoming.subarray(incoming.length - this.maxBytes) : incoming;
    if (kept.length !== incoming.length) {
      this.chunks.length = 0;
      this.bufferedBytes = 0;
      this.truncated = true;
    }

    this.chunks.push(kept);
    this.bufferedBytes += kept.length;

    while (this.bufferedBytes > this.maxBytes) {
      const first = this.chunks[0];
      if (first === undefined) {
        break;
      }

      const overflow = this.bufferedBytes - this.maxBytes;
      if (first.length <= overflow) {
        this.chunks.shift();
        this.bufferedBytes -= first.length;
      } else {
        this.chunks[0] = first.subarray(overflow);
        this.bufferedBytes -= overflow;
      }
      this.truncated = true;
    }
  }

  get output(): string {
    return Buffer.concat(this.chunks, this.bufferedBytes).toString('utf8');
  }
}

class DockerPiRpcProcessManager implements PiRpcProcessManager {
  private readonly config: AppConfig;
  private readonly repositories: PersistenceRepositories;
  private readonly workerManager: DockerWorkerManager;
  private readonly logger: Logger | undefined;

  constructor(options: PiRpcProcessManagerOptions) {
    this.config = options.config;
    this.repositories = options.repositories;
    this.workerManager = options.workerManager;
    this.logger = options.logger;
  }

  async startPiRpcProcess(input: StartPiRpcProcessInput): Promise<StartedPiRpcProcess> {
    const bootId = input.bootId ?? createWorkerBootId();
    const environment = buildPiRpcEnvironment({
      config: this.config,
      repositories: this.repositories,
      agent: input.agent,
      run: input.run,
      bootId,
    });
    const command = buildPiRpcCommand(input.agent);

    await clearLifecycleHandshake(this.config.dataDir, input.agent.id);

    let attachedExec: WorkerAttachedExecProcess;
    try {
      attachedExec = await this.workerManager.startAttachedExec(input.workerContainerId, command, {
        env: environment.env,
        workingDir: WORKER_REPO_PATH,
        user: WORKER_USER,
      });
    } catch (error) {
      throw new PiRpcError({
        code: 'rpc_process_start_failed',
        message: 'Failed to start Pi RPC process in worker container',
        phase: 'rpc',
        retryable: true,
        details: {
          command,
          env: environment.redactedEnv,
          error: publicErrorDetails(error),
        },
      });
    }

    const rawEventRunId = input.run?.id;
    const shouldPersistRawEvents = (input.persistRawEvents ?? this.config.debugRawPiEvents) && rawEventRunId !== undefined;
    const client = new DockerPiRpcProcess({
      attachedExec,
      bootId,
      defaultTimeoutMs: input.commandTimeoutMs ?? PI_RPC_DEFAULT_COMMAND_TIMEOUT_MS,
      stderrMaxBytes: input.stderrMaxBytes ?? PI_RPC_DEFAULT_STDERR_MAX_BYTES,
      redact: environment.redact,
      onEvent: input.onEvent,
      onProtocolError: input.onProtocolError,
      onRawStdoutRecord:
        shouldPersistRawEvents && rawEventRunId !== undefined
          ? (record) => {
              this.appendRawEvent(rawEventRunId, 'stdout', record, environment.redact);
            }
          : undefined,
    });

    try {
      const handshake =
        input.verifyLifecycleHandshake === false
          ? undefined
          : await waitForLifecycleHandshake({
              dataDir: this.config.dataDir,
              agentId: input.agent.id,
              bootId,
              timeoutMs: input.handshakeTimeoutMs,
            });

      if (input.resumeFromActiveSession === true) {
        await switchToPersistedSession(input.agent, client, { timeoutMs: input.commandTimeoutMs });
        await persistActiveSessionPath(this.repositories, input.agent, client, { timeoutMs: input.commandTimeoutMs });
      }

      return { client, bootId, handshake, environment };
    } catch (error) {
      client.close();
      if (error instanceof PiRpcError && error.payload.code === 'worker_missing_lifecycle_extension') {
        this.markRunErroredForMissingLifecycle(input.run, error);
        await this.workerManager.removeWorkerForAgent(input.agent.id);
      }
      throw error;
    }
  }

  private markRunErroredForMissingLifecycle(run: RunRecord | undefined, error: PiRpcError): void {
    if (run === undefined) {
      return;
    }

    this.repositories.runs.updateStatus(run.id, {
      status: 'ERROR',
      statusReason: error.payload.code,
      error: error.payload,
      finishedAt: new Date().toISOString(),
    });
  }

  private appendRawEvent(runId: string, source: 'stdout' | 'rpc', event: unknown, redact: (input: string) => string): void {
    try {
      this.repositories.rawPiEvents.append({
        runId,
        source,
        event: capRawPiEvent(redactUnknown(event, redact), this.config.rawPiEventMaxBytes),
      });
    } catch (error) {
      this.logger?.warn({ err: error, runId, source }, 'failed to persist raw Pi RPC event');
    }
  }
}

class DockerPiRpcProcess implements PiRpcClient {
  readonly stderr: BoundedTailBuffer;
  private readonly attachedExec: WorkerAttachedExecProcess;
  private readonly parser = new JsonlObjectParser();
  private readonly pending = new Map<string, PendingCommand>();
  private readonly defaultTimeoutMs: number;
  private readonly redact: (input: string) => string;
  private readonly onEvent: ((event: Record<string, unknown>) => void) | undefined;
  private readonly onProtocolError: ((error: unknown) => void) | undefined;
  private readonly onRawStdoutRecord: ((record: Record<string, unknown>) => void) | undefined;
  private requestCounter = 0;
  private exitPromise: Promise<PiRpcExitResult>;
  private resolveExit!: (result: PiRpcExitResult) => void;
  private closedInternal = false;

  constructor(options: DockerPiRpcProcessOptions) {
    this.attachedExec = options.attachedExec;
    this.bootId = options.bootId;
    this.defaultTimeoutMs = options.defaultTimeoutMs;
    this.redact = options.redact;
    this.onEvent = options.onEvent;
    this.onProtocolError = options.onProtocolError;
    this.onRawStdoutRecord = options.onRawStdoutRecord;
    this.stderr = new BoundedTailBuffer(options.stderrMaxBytes);
    this.exitPromise = new Promise((resolve) => {
      this.resolveExit = resolve;
    });

    const stdout = new Writable({
      write: (chunk: Buffer | string, _encoding, callback): void => {
        this.handleStdoutChunk(chunk);
        callback();
      },
    });
    const stderr = new Writable({
      write: (chunk: Buffer | string, _encoding, callback): void => {
        this.stderr.append(chunk);
        callback();
      },
    });

    this.attachedExec.demux(stdout, stderr);
    this.attachedExec.stream.once('close', () => {
      void this.handleClosed();
    });
    this.attachedExec.stream.once('end', () => {
      void this.handleClosed();
    });
    this.attachedExec.stream.once('error', (error) => {
      this.handleProtocolError(error);
      void this.handleClosed();
    });
  }

  readonly bootId: string;

  get closed(): boolean {
    return this.closedInternal;
  }

  async sendCommand<TData = unknown>(command: PiRpcCommand, options: PiRpcCommandOptions = {}): Promise<PiRpcResponse<TData>> {
    if (this.closedInternal) {
      throw this.processClosedError(command.type);
    }

    const id = this.nextRequestId();
    const request = { id, ...command };
    const serialized = `${JSON.stringify(request)}\n`;
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;

    const responsePromise = new Promise<PiRpcResponse<unknown>>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new PiRpcError({
            code: 'rpc_command_timeout',
            message: `Pi RPC command timed out: ${command.type}`,
            phase: 'rpc',
            retryable: true,
            details: { command: command.type, timeoutMs, stderr: this.redactedStderr() },
          }),
        );
      }, timeoutMs);
      this.pending.set(id, { commandType: command.type, resolve, reject, timeout });
    });

    try {
      this.attachedExec.stream.write(serialized);
    } catch (error) {
      this.clearPending(id);
      throw new PiRpcError({
        code: 'rpc_process_closed',
        message: `Failed to write Pi RPC command: ${command.type}`,
        phase: 'rpc',
        retryable: true,
        details: { command: command.type, error: publicErrorDetails(error), stderr: this.redactedStderr() },
      });
    }

    return (await responsePromise) as PiRpcResponse<TData>;
  }

  async sendPrompt(message: string, options: PiRpcCommandOptions = {}): Promise<void> {
    await this.sendCommand({ type: 'prompt', message }, options);
  }

  async getState(options: PiRpcCommandOptions = {}): Promise<PiRpcState> {
    const response = await this.sendCommand<PiRpcState>({ type: 'get_state' }, options);
    return assertObjectData(response, 'get_state') as PiRpcState;
  }

  async getLastAssistantText(options: PiRpcCommandOptions = {}): Promise<string | undefined> {
    const response = await this.sendCommand<PiRpcLastAssistantTextResponse>({ type: 'get_last_assistant_text' }, options);
    const data = assertObjectData(response, 'get_last_assistant_text') as PiRpcLastAssistantTextResponse;
    return typeof data.text === 'string' && data.text.length > 0 ? data.text : undefined;
  }

  async switchSession(sessionPath: string, options: PiRpcCommandOptions = {}): Promise<PiRpcSwitchSessionResult> {
    const response = await this.sendCommand<PiRpcSwitchSessionResult>({ type: 'switch_session', sessionPath }, options);
    return assertObjectData(response, 'switch_session') as PiRpcSwitchSessionResult;
  }

  async abort(options: PiRpcCommandOptions = {}): Promise<void> {
    await this.sendCommand({ type: 'abort' }, options);
  }

  async healthCheck(options: PiRpcCommandOptions = {}): Promise<PiRpcState> {
    if (this.closedInternal) {
      throw this.processClosedError('get_state');
    }

    return this.getState(options);
  }

  waitForExit(): Promise<PiRpcExitResult> {
    return this.exitPromise;
  }

  close(): void {
    if (this.closedInternal) {
      return;
    }

    try {
      this.attachedExec.stream.end();
    } catch {
      // best effort
    }

    try {
      this.attachedExec.stream.destroy();
    } catch {
      // best effort
    }

    void this.handleClosed();
  }

  private handleStdoutChunk(chunk: Buffer | string): void {
    let records: readonly Record<string, unknown>[];
    try {
      records = this.parser.push(chunk);
    } catch (error) {
      const protocolError = new PiRpcError({
        code: 'rpc_malformed_record',
        message: error instanceof Error ? error.message : 'Malformed Pi RPC JSONL record',
        phase: 'rpc',
        retryable: false,
        details: error instanceof JsonlParseError ? { line: error.line, lineNumber: error.lineNumber } : publicErrorDetails(error),
      });
      this.handleProtocolError(protocolError);
      return;
    }

    for (const record of records) {
      this.onRawStdoutRecord?.(record);
      this.handleRecord(record);
    }
  }

  private handleRecord(record: Record<string, unknown>): void {
    if (record.type === 'response' && typeof record.id === 'string') {
      const pending = this.pending.get(record.id);
      if (pending !== undefined) {
        this.pending.delete(record.id);
        clearTimeout(pending.timeout);
        const response = record as unknown as PiRpcResponse<unknown>;
        if (response.success === true) {
          pending.resolve(response);
        } else {
          pending.reject(
            new PiRpcError({
              code: 'rpc_command_failed',
              message: typeof response.error === 'string' ? response.error : `Pi RPC command failed: ${pending.commandType}`,
              phase: 'rpc',
              retryable: false,
              details: { command: pending.commandType, response, stderr: this.redactedStderr() },
            }),
          );
        }
        return;
      }
    }

    this.onEvent?.(record);
  }

  private handleProtocolError(error: unknown): void {
    this.onProtocolError?.(error);
  }

  private async handleClosed(): Promise<void> {
    if (this.closedInternal) {
      return;
    }

    this.closedInternal = true;
    const result = await this.inspectExitBestEffort();
    for (const [id, pending] of this.pending.entries()) {
      clearTimeout(pending.timeout);
      pending.reject(this.processClosedError(pending.commandType, result));
      this.pending.delete(id);
    }
    this.resolveExit(result);
  }

  private async inspectExitBestEffort(): Promise<PiRpcExitResult> {
    try {
      const inspect = await this.attachedExec.inspect();
      return {
        exitCode: inspect.exitCode,
        running: inspect.running,
        stderr: this.redactedStderr(),
        stderrTruncated: this.stderr.truncated,
      };
    } catch (error) {
      return {
        exitCode: null,
        running: false,
        stderr: `${this.redactedStderr()}${this.redactedStderr().length > 0 ? '\n' : ''}${String((error as Error).message)}`,
        stderrTruncated: this.stderr.truncated,
      };
    }
  }

  private nextRequestId(): string {
    this.requestCounter += 1;
    return `pi-rpc-${this.bootId}-${this.requestCounter}`;
  }

  private clearPending(id: string): void {
    const pending = this.pending.get(id);
    if (pending !== undefined) {
      clearTimeout(pending.timeout);
      this.pending.delete(id);
    }
  }

  private processClosedError(command: string, exit?: PiRpcExitResult): PiRpcError {
    return new PiRpcError({
      code: 'rpc_process_closed',
      message: `Pi RPC process is not available for command: ${command}`,
      phase: 'rpc',
      retryable: true,
      details: exit ?? { stderr: this.redactedStderr(), stderrTruncated: this.stderr.truncated },
    });
  }

  private redactedStderr(): string {
    return this.redact(this.stderr.output);
  }
}

function parseJsonlObjectLine(line: string, lineNumber: number): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line) as unknown;
  } catch (error) {
    throw new JsonlParseError(`Invalid JSONL record at line ${lineNumber}: ${(error as Error).message}`, line, lineNumber);
  }

  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new JsonlParseError(`JSONL record at line ${lineNumber} must be an object`, line, lineNumber);
  }

  return parsed as Record<string, unknown>;
}

async function readLifecycleHandshakeFile(filePath: string): Promise<LifecycleHandshake | undefined> {
  let raw: string;
  try {
    raw = await fs.readFile(filePath, 'utf8');
  } catch (error) {
    if (isNodeErrorWithCode(error, 'ENOENT')) {
      return undefined;
    }

    throw error;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }

  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return undefined;
  }

  const record = parsed as Record<string, unknown>;
  if (typeof record.bootId !== 'string' || typeof record.protocolVersion !== 'number' || typeof record.cwd !== 'string') {
    return undefined;
  }

  return record as unknown as LifecycleHandshake;
}

function assertObjectData(response: PiRpcResponse<unknown>, command: string): Record<string, unknown> {
  const data = response.data;
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    throw new PiRpcError({
      code: 'rpc_command_failed',
      message: `Pi RPC ${command} response did not include object data`,
      phase: 'rpc',
      retryable: false,
      details: { response },
    });
  }

  return data as Record<string, unknown>;
}

function redactEnvValue(name: string, value: string, redact: (input: string) => string): string {
  const redacted = redact(value);
  if (redacted !== value) {
    return '[REDACTED]';
  }

  if (/TOKEN|KEY|SECRET|PASSWORD/i.test(name)) {
    return '[REDACTED]';
  }

  return value;
}

function sessionPathError(message: string, details: unknown): PiRpcError {
  return new PiRpcError({
    code: 'rpc_session_path_invalid',
    message,
    phase: 'session',
    retryable: false,
    details,
  });
}

function redactUnknown(value: unknown, redact: (input: string) => string): unknown {
  if (typeof value === 'string') {
    return redact(value);
  }

  if (Array.isArray(value)) {
    return value.map((item) => redactUnknown(item, redact));
  }

  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactUnknown(item, redact)]));
  }

  return value;
}

function capRawPiEvent(event: unknown, maxBytes: number): unknown {
  const serialized = JSON.stringify(event);
  const bytes = Buffer.byteLength(serialized, 'utf8');
  if (bytes <= maxBytes) {
    return event;
  }

  const tail = Buffer.from(serialized).subarray(Math.max(0, bytes - maxBytes)).toString('utf8');
  return {
    truncated: true,
    originalBytes: bytes,
    tail,
  };
}

function publicErrorDetails(error: unknown): Record<string, unknown> {
  if (error instanceof PiRpcError) {
    return { error: error.payload };
  }

  if (error instanceof Error) {
    return { name: error.name, message: error.message };
  }

  return { message: String(error) };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isNodeErrorWithCode(error: unknown, code: string): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === code;
}
