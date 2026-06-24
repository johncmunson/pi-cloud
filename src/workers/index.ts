import fs from 'node:fs/promises';
import { Writable, type Duplex } from 'node:stream';

import Docker from 'dockerode';
import type { Logger } from 'pino';

import type { AppConfig } from '../config/index.js';
import {
  ensureAgentDataDirectory,
  type AgentRecord,
  type JsonObject,
  type PersistenceRepositories,
  type WorkerContainerRecord,
} from '../persistence/index.js';

export const WORKER_PROTOCOL_VERSION = 1;
export const WORKER_UID = 10_001;
export const WORKER_GID = 10_001;
export const WORKER_USER = `${WORKER_UID}:${WORKER_GID}`;
export const WORKER_HOME = '/home/pi-cloud';
export const WORKER_WORKSPACE_PATH = '/workspace';
export const WORKER_REPO_PATH = '/workspace/repo';
export const WORKER_SESSION_MOUNT_PATH = '/pi-cloud/agent/sessions';
export const WORKER_CONTROL_MOUNT_PATH = '/pi-cloud/agent/control';
export const WORKER_LIFECYCLE_EXTENSION_PATH = `${WORKER_HOME}/.pi/agent/extensions/pi-cloud-lifecycle/index.ts`;
export const WORKER_GIT_ASKPASS_PATH = '/usr/local/bin/pi-cloud-git-askpass';

export const WORKER_CONTAINER_LABELS = Object.freeze({
  managed: 'pi-cloud.managed',
  agentId: 'pi-cloud.agent-id',
  protocol: 'pi-cloud.worker-protocol',
});

export const WORKER_IMAGE_LABELS = Object.freeze({
  worker: 'io.pi-cloud.worker',
  protocol: 'io.pi-cloud.worker.protocol',
});

export interface ResolvedWorkerResourceLimits extends JsonObject {
  readonly cpus: number;
  readonly memoryBytes: number;
  readonly pids: number;
  readonly runTimeoutSeconds: number;
  readonly containerIdleTtlSeconds: number;
}

export interface WorkerImageCompatibility {
  readonly image: string;
  readonly compatible: boolean;
  readonly labels: Readonly<Record<string, string>>;
  readonly issues: readonly string[];
}

export interface WorkerProbeCheck {
  readonly name: string;
  readonly ok: boolean;
  readonly command?: readonly string[];
  readonly exitCode?: number | null;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly message?: string;
}

export interface WorkerProbeResult {
  readonly compatible: boolean;
  readonly checks: readonly WorkerProbeCheck[];
}

export interface WorkerExecOptions {
  readonly env?: Readonly<Record<string, string>>;
  readonly workingDir?: string;
  readonly user?: string;
  readonly maxOutputBytes?: number;
}

export interface WorkerExecResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
}

export interface WorkerAttachedExecOptions {
  readonly env?: Readonly<Record<string, string>>;
  readonly workingDir?: string;
  readonly user?: string;
}

export interface WorkerAttachedExecInspect {
  readonly running: boolean;
  readonly exitCode: number | null;
  readonly pid: number;
}

export interface WorkerAttachedExecProcess {
  readonly execId: string;
  readonly stream: Duplex;
  demux(stdout: Writable, stderr: Writable): void;
  inspect(): Promise<WorkerAttachedExecInspect>;
}

export interface WorkerContainerReconciliationResult {
  readonly discovered: number;
  readonly removed: number;
  readonly failed: number;
}

export interface DockerWorkerManagerOptions {
  readonly config: AppConfig;
  readonly repositories: PersistenceRepositories;
  readonly logger: Logger;
  readonly docker?: Docker;
}

export interface DockerWorkerManager {
  createIdleWorker(agent: AgentRecord): Promise<WorkerContainerRecord>;
  exec(containerId: string, command: readonly string[], options?: WorkerExecOptions): Promise<WorkerExecResult>;
  startAttachedExec(containerId: string, command: readonly string[], options?: WorkerAttachedExecOptions): Promise<WorkerAttachedExecProcess>;
  probeImage(image: string): Promise<WorkerImageCompatibility>;
  probeContainer(containerId: string): Promise<WorkerProbeResult>;
  removeWorkerForAgent(agentId: string): Promise<boolean>;
  removeContainer(containerId: string): Promise<boolean>;
  reconcileLabeledContainers(): Promise<WorkerContainerReconciliationResult>;
}

export type WorkerManagerErrorCode = 'worker_image_unavailable' | 'worker_image_incompatible' | 'worker_container_error';

export interface WorkerManagerErrorPayload {
  readonly code: WorkerManagerErrorCode;
  readonly message: string;
  readonly phase: 'worker';
  readonly retryable: boolean;
  readonly details?: unknown;
}

export class WorkerManagerError extends Error {
  readonly payload: WorkerManagerErrorPayload;

  constructor(payload: WorkerManagerErrorPayload) {
    super(payload.message);
    this.name = 'WorkerManagerError';
    this.payload = payload;
  }
}

export class WorkerResourceLimitValidationError extends Error {
  readonly field: string;

  constructor(field: string, message: string) {
    super(message);
    this.name = 'WorkerResourceLimitValidationError';
    this.field = field;
  }
}

const DEFAULT_EXEC_OUTPUT_BYTES = 1024 * 1024;

export function createDockerWorkerManager(options: DockerWorkerManagerOptions): DockerWorkerManager {
  return new DockerodeWorkerManager(options);
}

export function workerContainerLabels(agentId: string): Readonly<Record<string, string>> {
  return {
    [WORKER_CONTAINER_LABELS.managed]: 'true',
    [WORKER_CONTAINER_LABELS.agentId]: agentId,
    [WORKER_CONTAINER_LABELS.protocol]: String(WORKER_PROTOCOL_VERSION),
  };
}

export function resolveWorkerResourceLimits(input: JsonObject | undefined, config: AppConfig): ResolvedWorkerResourceLimits {
  const record = input ?? {};

  return {
    cpus: readLimit(record, 'cpus', config.workerDefaults.cpus, {
      integer: false,
      max: config.workerMaximums.cpus,
    }),
    memoryBytes: readLimit(record, 'memoryBytes', config.workerDefaults.memoryBytes, {
      integer: true,
      max: config.workerMaximums.memoryBytes,
    }),
    pids: readLimit(record, 'pids', config.workerDefaults.pids, {
      integer: true,
      max: config.workerMaximums.pids,
    }),
    runTimeoutSeconds: readLimit(record, 'runTimeoutSeconds', config.runTimeoutSeconds, {
      integer: true,
      max: config.runTimeoutSeconds,
    }),
    containerIdleTtlSeconds: readLimit(record, 'containerIdleTtlSeconds', config.containerIdleTtlSeconds, {
      integer: true,
      max: config.containerIdleTtlSeconds,
      allowZero: true,
    }),
  };
}

class DockerodeWorkerManager implements DockerWorkerManager {
  private readonly config: AppConfig;
  private readonly repositories: PersistenceRepositories;
  private readonly logger: Logger;
  private readonly docker: Docker;

  constructor(options: DockerWorkerManagerOptions) {
    this.config = options.config;
    this.repositories = options.repositories;
    this.logger = options.logger;
    this.docker = options.docker ?? new Docker({ socketPath: '/var/run/docker.sock' });
  }

  async createIdleWorker(agent: AgentRecord): Promise<WorkerContainerRecord> {
    const resourceLimits = resolveWorkerResourceLimits(agent.resourceLimits, this.config);
    const paths = await ensureAgentDataDirectory(this.config.dataDir, agent.id);
    await prepareWorkerMountDirectory(paths.sessions);
    await prepareWorkerMountDirectory(paths.control);
    await prepareWorkerMountDirectory(paths.controlRuns);
    await this.assertImageCompatible(agent.workerImage);

    await this.removeWorkerForAgent(agent.id);

    let containerId: string | undefined;
    try {
      const container = await this.docker.createContainer({
        Image: agent.workerImage,
        User: WORKER_USER,
        WorkingDir: WORKER_WORKSPACE_PATH,
        Cmd: ['sleep', 'infinity'],
        Env: [
          `HOME=${WORKER_HOME}`,
          `PI_CLOUD_AGENT_ID=${agent.id}`,
          `PI_CLOUD_WORKER_PROTOCOL=${WORKER_PROTOCOL_VERSION}`,
        ],
        Labels: { ...workerContainerLabels(agent.id) },
        Tty: false,
        OpenStdin: false,
        AttachStdout: false,
        AttachStderr: false,
        HostConfig: {
          AutoRemove: false,
          Init: true,
          Memory: resourceLimits.memoryBytes,
          NanoCpus: cpusToNanoCpus(resourceLimits.cpus),
          PidsLimit: resourceLimits.pids,
          Mounts: [
            {
              Type: 'bind',
              Source: paths.sessions,
              Target: WORKER_SESSION_MOUNT_PATH,
              ReadOnly: false,
            },
            {
              Type: 'bind',
              Source: paths.control,
              Target: WORKER_CONTROL_MOUNT_PATH,
              ReadOnly: false,
            },
          ],
        },
      });

      containerId = container.id;
      this.repositories.workerContainers.upsert({
        agentId: agent.id,
        dockerContainerId: container.id,
        image: agent.workerImage,
        state: 'creating',
      });

      await container.start();
      this.repositories.workerContainers.upsert({
        agentId: agent.id,
        dockerContainerId: container.id,
        image: agent.workerImage,
        state: 'running',
        lastSeenAt: new Date().toISOString(),
      });

      const probe = await this.probeContainer(container.id);
      if (!probe.compatible) {
        throw new WorkerManagerError({
          code: 'worker_image_incompatible',
          message: `Worker image is incompatible with the Pi Cloud worker contract: ${agent.workerImage}`,
          phase: 'worker',
          retryable: false,
          details: probe,
        });
      }

      return this.repositories.workerContainers.upsert({
        agentId: agent.id,
        dockerContainerId: container.id,
        image: agent.workerImage,
        state: 'running',
        lastSeenAt: new Date().toISOString(),
        probe,
      });
    } catch (error) {
      if (containerId !== undefined) {
        await this.removeContainer(containerId);
        this.repositories.workerContainers.deleteForAgent(agent.id);
      }

      if (error instanceof WorkerManagerError) {
        throw error;
      }

      throw new WorkerManagerError({
        code: 'worker_container_error',
        message: `Failed to create worker container for Agent ${agent.id}`,
        phase: 'worker',
        retryable: true,
        details: publicErrorDetails(error),
      });
    }
  }

  async exec(containerId: string, command: readonly string[], options: WorkerExecOptions = {}): Promise<WorkerExecResult> {
    if (command.length === 0) {
      throw new Error('Docker exec command must not be empty');
    }

    const container = this.docker.getContainer(containerId);
    const dockerExec = await container.exec({
      AttachStdout: true,
      AttachStderr: true,
      Tty: false,
      Cmd: [...command],
      Env: envRecordToDockerEnv(options.env),
      WorkingDir: options.workingDir,
      User: options.user,
    });

    const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_EXEC_OUTPUT_BYTES;
    const stdout = new BoundedOutputCollector(maxOutputBytes);
    const stderr = new BoundedOutputCollector(maxOutputBytes);
    const stream = await dockerExec.start({ Detach: false, Tty: false });

    container.modem.demuxStream(stream, stdout, stderr);
    await waitForStream(stream);

    const inspect = await dockerExec.inspect();
    return {
      exitCode: inspect.ExitCode,
      stdout: stdout.output,
      stderr: stderr.output,
      stdoutTruncated: stdout.truncated,
      stderrTruncated: stderr.truncated,
    };
  }

  async startAttachedExec(
    containerId: string,
    command: readonly string[],
    options: WorkerAttachedExecOptions = {},
  ): Promise<WorkerAttachedExecProcess> {
    if (command.length === 0) {
      throw new Error('Docker exec command must not be empty');
    }

    const container = this.docker.getContainer(containerId);
    const dockerExec = await container.exec({
      AttachStdin: true,
      AttachStdout: true,
      AttachStderr: true,
      Tty: false,
      Cmd: [...command],
      Env: envRecordToDockerEnv(options.env),
      WorkingDir: options.workingDir,
      User: options.user,
    });
    const stream = await dockerExec.start({ Detach: false, Tty: false, hijack: true, stdin: true });

    return {
      execId: dockerExec.id,
      stream,
      demux: (stdout: Writable, stderr: Writable): void => {
        container.modem.demuxStream(stream, stdout, stderr);
      },
      inspect: async (): Promise<WorkerAttachedExecInspect> => {
        const inspect = await dockerExec.inspect();
        return {
          running: inspect.Running,
          exitCode: inspect.ExitCode,
          pid: inspect.Pid,
        };
      },
    };
  }

  async probeImage(image: string): Promise<WorkerImageCompatibility> {
    const inspect = await this.inspectImageAvailable(image);
    const labels = inspect.Config?.Labels ?? {};
    const issues: string[] = [];

    if (labels[WORKER_IMAGE_LABELS.worker] !== 'true') {
      issues.push(`missing image label ${WORKER_IMAGE_LABELS.worker}=true`);
    }

    if (labels[WORKER_IMAGE_LABELS.protocol] !== String(WORKER_PROTOCOL_VERSION)) {
      issues.push(`missing image label ${WORKER_IMAGE_LABELS.protocol}=${WORKER_PROTOCOL_VERSION}`);
    }

    return {
      image,
      compatible: issues.length === 0,
      labels,
      issues,
    };
  }

  async probeContainer(containerId: string): Promise<WorkerProbeResult> {
    const checks: WorkerProbeCheck[] = [];
    const container = this.docker.getContainer(containerId);

    try {
      const inspect = await container.inspect();
      checks.push({
        name: 'container_running',
        ok: inspect.State.Running === true,
        message: inspect.State.Running === true ? undefined : `container state is ${inspect.State.Status}`,
      });
      checks.push({
        name: 'no_docker_socket_mount',
        ok: !containerHasDockerSocketMount(inspect),
        message: containerHasDockerSocketMount(inspect) ? 'container must not mount /var/run/docker.sock' : undefined,
      });
    } catch (error) {
      checks.push({
        name: 'container_inspect',
        ok: false,
        message: error instanceof Error ? error.message : 'failed to inspect container',
      });
      return { compatible: false, checks };
    }

    checks.push(await this.runProbeCheck(containerId, 'worker_user', ['id', '-u'], (result) => result.stdout.trim() === String(WORKER_UID)));
    checks.push(await this.runProbeCheck(containerId, 'worker_group', ['id', '-g'], (result) => result.stdout.trim() === String(WORKER_GID)));
    checks.push(await this.runProbeCheck(containerId, 'bash_available', ['/bin/sh', '-lc', 'command -v bash && bash --version | head -n 1']));
    checks.push(await this.runProbeCheck(containerId, 'git_available', ['/bin/sh', '-lc', 'command -v git && git --version']));
    checks.push(await this.runProbeCheck(containerId, 'ripgrep_available', ['/bin/sh', '-lc', 'command -v rg && rg --version | head -n 1']));
    checks.push(await this.runProbeCheck(containerId, 'pi_available', ['/bin/sh', '-lc', 'command -v pi && pi --version']));
    checks.push(await this.runProbeCheck(containerId, 'workspace_writable', ['/bin/sh', '-lc', writableCheckCommand(WORKER_WORKSPACE_PATH)]));
    checks.push(await this.runProbeCheck(containerId, 'sessions_writable', ['/bin/sh', '-lc', writableCheckCommand(WORKER_SESSION_MOUNT_PATH)]));
    checks.push(await this.runProbeCheck(containerId, 'control_writable', ['/bin/sh', '-lc', writableCheckCommand(WORKER_CONTROL_MOUNT_PATH)]));
    checks.push(await this.runProbeCheck(containerId, 'lifecycle_extension_present', ['/bin/sh', '-lc', `test -f ${shellQuote(WORKER_LIFECYCLE_EXTENSION_PATH)}`]));

    return {
      compatible: checks.every((check) => check.ok),
      checks,
    };
  }

  async removeWorkerForAgent(agentId: string): Promise<boolean> {
    let removed = false;
    const persisted = this.repositories.workerContainers.getForAgent(agentId);
    if (persisted !== undefined) {
      removed = (await this.removeContainer(persisted.dockerContainerId)) || removed;
    }

    try {
      const containers = await this.docker.listContainers({
        all: true,
        filters: {
          label: [`${WORKER_CONTAINER_LABELS.managed}=true`, `${WORKER_CONTAINER_LABELS.agentId}=${agentId}`],
        },
      });
      for (const container of containers) {
        removed = (await this.removeContainer(container.Id)) || removed;
      }
    } catch (error) {
      this.logger.warn({ err: error, agentId }, 'failed to list Docker workers for Agent removal');
    }

    this.repositories.workerContainers.deleteForAgent(agentId);
    return removed;
  }

  async removeContainer(containerId: string): Promise<boolean> {
    try {
      await this.docker.getContainer(containerId).remove({ force: true, v: true });
      return true;
    } catch (error) {
      if (isDockerNotFoundError(error)) {
        return false;
      }

      this.logger.warn({ err: error, dockerContainerId: containerId }, 'failed to remove Docker worker container');
      return false;
    }
  }

  async reconcileLabeledContainers(): Promise<WorkerContainerReconciliationResult> {
    const containers = await this.docker.listContainers({
      all: true,
      filters: { label: [`${WORKER_CONTAINER_LABELS.managed}=true`] },
    });

    let removed = 0;
    let failed = 0;
    const reconciledAgentIds = new Set<string>();
    for (const container of containers) {
      if (await this.removeContainer(container.Id)) {
        removed += 1;
      } else {
        failed += 1;
      }

      const agentId = container.Labels?.[WORKER_CONTAINER_LABELS.agentId];
      if (agentId !== undefined) {
        reconciledAgentIds.add(agentId);
        this.repositories.workerContainers.deleteForAgent(agentId);
      }
    }

    for (const persisted of this.repositories.workerContainers.list()) {
      if (!reconciledAgentIds.has(persisted.agentId)) {
        this.repositories.workerContainers.deleteForAgent(persisted.agentId);
      }
    }

    return {
      discovered: containers.length,
      removed,
      failed,
    };
  }

  private async assertImageCompatible(image: string): Promise<void> {
    const compatibility = await this.probeImage(image);
    if (!compatibility.compatible) {
      throw new WorkerManagerError({
        code: 'worker_image_incompatible',
        message: `Worker image is incompatible with the Pi Cloud worker contract: ${image}`,
        phase: 'worker',
        retryable: false,
        details: compatibility,
      });
    }
  }

  private async inspectImageAvailable(image: string): Promise<Docker.ImageInspectInfo> {
    try {
      return await this.docker.getImage(image).inspect();
    } catch (error) {
      if (!isDockerNotFoundError(error)) {
        throw error;
      }
    }

    try {
      const pullStream = await this.docker.pull(image);
      await followDockerProgress(this.docker, pullStream);
      return await this.docker.getImage(image).inspect();
    } catch (error) {
      throw new WorkerManagerError({
        code: 'worker_image_unavailable',
        message: `Worker image is unavailable: ${image}`,
        phase: 'worker',
        retryable: true,
        details: publicErrorDetails(error),
      });
    }
  }

  private async runProbeCheck(
    containerId: string,
    name: string,
    command: readonly string[],
    predicate: (result: WorkerExecResult) => boolean = (result) => result.exitCode === 0,
  ): Promise<WorkerProbeCheck> {
    try {
      const result = await this.exec(containerId, command, { maxOutputBytes: 16 * 1024 });
      const ok = result.exitCode === 0 && predicate(result);
      return {
        name,
        ok,
        command,
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
        message: ok ? undefined : `probe command failed: ${name}`,
      };
    } catch (error) {
      return {
        name,
        ok: false,
        command,
        message: error instanceof Error ? error.message : `probe command failed: ${name}`,
      };
    }
  }
}

class BoundedOutputCollector extends Writable {
  private readonly chunks: Buffer[] = [];
  private bytes = 0;
  truncated = false;

  constructor(private readonly maxBytes: number) {
    super();
  }

  get output(): string {
    return Buffer.concat(this.chunks).toString('utf8');
  }

  override _write(chunk: Buffer | string, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    const remaining = this.maxBytes - this.bytes;

    if (remaining <= 0) {
      this.truncated = true;
      callback();
      return;
    }

    if (buffer.length > remaining) {
      this.chunks.push(buffer.subarray(0, remaining));
      this.bytes += remaining;
      this.truncated = true;
      callback();
      return;
    }

    this.chunks.push(buffer);
    this.bytes += buffer.length;
    callback();
  }
}

function readLimit(
  record: JsonObject,
  field: keyof ResolvedWorkerResourceLimits,
  defaultValue: number,
  options: { readonly integer: boolean; readonly max: number; readonly allowZero?: boolean },
): number {
  const value = record[field];
  const numberValue = value === undefined ? defaultValue : value;
  const minimum = options.allowZero === true ? 0 : 0;

  if (typeof numberValue !== 'number' || !Number.isFinite(numberValue) || numberValue < minimum || (numberValue === 0 && options.allowZero !== true)) {
    const description = options.allowZero === true ? 'a non-negative number' : 'a positive number';
    throw new WorkerResourceLimitValidationError(`resourceLimits.${field}`, `resourceLimits.${field} must be ${description}`);
  }

  if (options.integer && !Number.isSafeInteger(numberValue)) {
    throw new WorkerResourceLimitValidationError(`resourceLimits.${field}`, `resourceLimits.${field} must be a safe integer`);
  }

  if (numberValue > options.max) {
    throw new WorkerResourceLimitValidationError(
      `resourceLimits.${field}`,
      `resourceLimits.${field} must be less than or equal to the configured maximum ${options.max}`,
    );
  }

  return numberValue;
}

function cpusToNanoCpus(cpus: number): number {
  return Math.max(1, Math.round(cpus * 1_000_000_000));
}

async function prepareWorkerMountDirectory(directory: string): Promise<void> {
  try {
    await fs.chown(directory, WORKER_UID, WORKER_GID);
    await fs.chmod(directory, 0o770);
  } catch {
    await fs.chmod(directory, 0o777);
  }
}

function envRecordToDockerEnv(env: Readonly<Record<string, string>> | undefined): string[] | undefined {
  if (env === undefined) {
    return undefined;
  }

  return Object.entries(env).map(([name, value]) => `${name}=${value}`);
}

function writableCheckCommand(directory: string): string {
  const quotedDirectory = shellQuote(directory);
  const marker = `${quotedDirectory}/.pi-cloud-write-test-$$`;
  return `test -d ${quotedDirectory} && test -w ${quotedDirectory} && touch ${marker} && rm -f ${marker}`;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

function containerHasDockerSocketMount(inspect: Docker.ContainerInspectInfo): boolean {
  const socketPath = '/var/run/docker.sock';
  return inspect.Mounts.some((mount) => mount.Source === socketPath || mount.Destination === socketPath || mount.Name === socketPath);
}

function waitForStream(stream: NodeJS.ReadableStream): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error): void => {
      if (settled) {
        return;
      }

      settled = true;
      stream.off('end', onEnd);
      stream.off('close', onClose);
      stream.off('error', onError);
      if (error !== undefined) {
        reject(error);
        return;
      }

      resolve();
    };

    const onEnd = (): void => finish();
    const onClose = (): void => finish();
    const onError = (error: Error): void => finish(error);

    stream.once('end', onEnd);
    stream.once('close', onClose);
    stream.once('error', onError);
  });
}

function followDockerProgress(docker: Docker, stream: NodeJS.ReadableStream): Promise<void> {
  return new Promise((resolve, reject) => {
    docker.modem.followProgress(stream, (error: Error | null) => {
      if (error !== null) {
        reject(error);
        return;
      }

      resolve();
    });
  });
}

function isDockerNotFoundError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }

  const statusCode = (error as { readonly statusCode?: unknown }).statusCode;
  return statusCode === 404 || /not found|no such image|no such container/i.test(error.message);
}

function publicErrorDetails(error: unknown): Record<string, unknown> {
  if (error instanceof WorkerManagerError) {
    return { error: error.payload };
  }

  if (error instanceof Error) {
    return { name: error.name, message: error.message };
  }

  return { message: String(error) };
}
