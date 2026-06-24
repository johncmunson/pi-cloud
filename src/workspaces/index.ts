import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';

import type { AppConfig } from '../config/index.js';
import { buildGitAuthEnvironment, parseGitHubRepoUrl, type GitAuthEnvironment, type GitAuthTokenSource, type ParsedGitHubRepoUrl } from '../git/index.js';
import {
  agentDataPaths,
  type AgentDataPaths,
  type AgentRecord,
  type PersistenceRepositories,
  type RunRecord,
} from '../persistence/index.js';
import {
  WORKER_CONTROL_MOUNT_PATH,
  WORKER_GIT_ASKPASS_PATH,
  WORKER_GID,
  WORKER_REPO_PATH,
  WORKER_SESSION_MOUNT_PATH,
  WORKER_UID,
  WORKER_WORKSPACE_PATH,
  resolveWorkerResourceLimits,
  type DockerWorkerManager,
  type WorkerExecResult,
} from '../workers/index.js';

export const CONTROL_PROTOCOL_VERSION = 1;
export const LIFECYCLE_EVENTS_FILE_NAME = 'events.jsonl';

export type GitWorkspaceErrorCode =
  | 'git_workspace_cleanup_failed'
  | 'git_clone_failed'
  | 'git_default_branch_resolution_failed'
  | 'git_starting_ref_not_found'
  | 'git_base_commit_resolution_failed'
  | 'git_followup_state_missing'
  | 'git_followup_checkout_failed';

export type GitWorkspacePhase = 'git_clone' | 'git_checkout';

export interface GitWorkspaceErrorPayload {
  readonly code: GitWorkspaceErrorCode;
  readonly message: string;
  readonly phase: GitWorkspacePhase;
  readonly retryable: boolean;
  readonly details?: unknown;
}

export class GitWorkspaceError extends Error {
  readonly payload: GitWorkspaceErrorPayload;

  constructor(payload: GitWorkspaceErrorPayload) {
    super(payload.message);
    this.name = 'GitWorkspaceError';
    this.payload = payload;
  }
}

export interface WorkspacePreparerOptions {
  readonly config: AppConfig;
  readonly repositories: PersistenceRepositories;
  readonly workerManager: DockerWorkerManager;
  readonly now?: () => Date;
}

export interface PrepareColdRunInput {
  readonly agent: AgentRecord;
  readonly run: RunRecord;
  readonly workerContainerId: string;
  readonly deadlineAt?: Date | string;
}

export interface PreparedWorkspace {
  readonly agent: AgentRecord;
  readonly run: RunRecord;
  readonly repo: ParsedGitHubRepoUrl;
  readonly resolvedStartingRef: string;
  readonly baseCommit: string;
  readonly checkoutCommit: string;
  readonly branchName?: string;
  readonly coldStart: true;
  readonly followUp: boolean;
  readonly checkedOutRemoteBranch?: boolean;
  readonly gitAuthTokenSource: GitAuthTokenSource;
  readonly controlFiles: WrittenRunControlFiles;
}

export interface WorkspacePreparer {
  prepareColdFirstRun(input: PrepareColdRunInput): Promise<PreparedWorkspace>;
  prepareColdFollowUp(input: PrepareColdRunInput): Promise<PreparedWorkspace>;
}

export interface ControlFilePaths {
  readonly agentData: AgentDataPaths;
  readonly runDirectory: string;
  readonly currentJson: string;
  readonly requestJson: string;
  readonly lifecycleEventsJsonl: string;
}

export interface ControlPathContract {
  readonly repo: string;
  readonly control: string;
  readonly sessions: string;
}

export interface CurrentControlFile {
  readonly protocolVersion: number;
  readonly agentId: string;
  readonly runId: string;
  readonly coldStart: boolean;
  readonly deadlineAt: string;
  readonly repo: {
    readonly url: string;
    readonly startingRef: string;
  };
  readonly branchName?: string;
  readonly branchIsExplicit: boolean;
  readonly baseCommit: string;
  readonly setupCommand?: string;
  readonly paths: ControlPathContract;
}

export interface RunRequestControlFile {
  readonly protocolVersion: number;
  readonly agentId: string;
  readonly runId: string;
  readonly prompt: {
    readonly text: string;
  };
  readonly model: string;
  readonly coldStart: boolean;
  readonly deadlineAt: string;
  readonly repo: {
    readonly url: string;
    readonly startingRef: string;
  };
  readonly branchName?: string;
  readonly branchIsExplicit: boolean;
  readonly baseCommit: string;
  readonly createdAt: string;
}

export interface WriteRunControlFilesInput {
  readonly dataDir: string;
  readonly agent: AgentRecord;
  readonly run: RunRecord;
  readonly coldStart: boolean;
  readonly deadlineAt: Date | string;
  readonly resolvedStartingRef: string;
  readonly baseCommit: string;
  readonly branchName?: string;
}

export interface WrittenRunControlFiles {
  readonly paths: ControlFilePaths;
  readonly current: CurrentControlFile;
  readonly request: RunRequestControlFile;
}

export interface LifecycleEventRecord {
  readonly ts?: string;
  readonly runId?: string;
  readonly phase?: string;
  readonly level?: string;
  readonly message?: string;
  readonly [key: string]: unknown;
}

export interface LifecycleEventTailerOptions {
  readonly filePath: string;
  readonly pollIntervalMs?: number;
}

export class LifecycleEventParseError extends Error {
  constructor(
    message: string,
    readonly line: string,
  ) {
    super(message);
    this.name = 'LifecycleEventParseError';
  }
}

export class LifecycleEventFileTailer {
  private readonly filePath: string;
  private readonly pollIntervalMs: number;
  private offset = 0;
  private bufferedText = '';
  private timer: NodeJS.Timeout | undefined;
  private polling = false;

  constructor(options: LifecycleEventTailerOptions) {
    this.filePath = options.filePath;
    this.pollIntervalMs = options.pollIntervalMs ?? 250;
  }

  async poll(): Promise<readonly LifecycleEventRecord[]> {
    const file = await readOptionalFile(this.filePath);
    if (file === undefined) {
      return [];
    }

    if (file.length < this.offset) {
      this.offset = 0;
      this.bufferedText = '';
    }

    const chunk = file.subarray(this.offset);
    this.offset = file.length;
    if (chunk.length === 0) {
      return [];
    }

    this.bufferedText += chunk.toString('utf8');
    const lines = this.bufferedText.split('\n');
    this.bufferedText = lines.pop() ?? '';

    const events: LifecycleEventRecord[] = [];
    for (const rawLine of lines) {
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      if (line.trim().length === 0) {
        continue;
      }

      events.push(parseLifecycleEventLine(line));
    }

    return events;
  }

  start(
    onEvent: (event: LifecycleEventRecord) => void,
    onError: (error: unknown) => void = () => undefined,
  ): void {
    if (this.timer !== undefined) {
      return;
    }

    this.timer = setInterval(() => {
      if (this.polling) {
        return;
      }

      this.polling = true;
      void this.poll()
        .then((events) => {
          for (const event of events) {
            onEvent(event);
          }
        })
        .catch(onError)
        .finally(() => {
          this.polling = false;
        });
    }, this.pollIntervalMs);
  }

  stop(): void {
    if (this.timer === undefined) {
      return;
    }

    clearInterval(this.timer);
    this.timer = undefined;
  }
}

const CONTROL_RUN_FILES_TO_CLEAN = Object.freeze([
  'request.json',
  LIFECYCLE_EVENTS_FILE_NAME,
  'branch.json',
  'setup.json',
  'finalization.json',
  'error.json',
  'stop.json',
]);
const DEFAULT_GIT_OUTPUT_BYTES = 256 * 1024;

export function createWorkspacePreparer(options: WorkspacePreparerOptions): WorkspacePreparer {
  return new DockerWorkspacePreparer(options);
}

export async function initializeRunControlDirectory(dataDir: string, agentId: string, runId: string): Promise<ControlFilePaths> {
  const agentData = agentDataPaths(dataDir, agentId);
  const runDirectory = path.join(agentData.controlRuns, runId);

  await prepareWorkerWritableDirectory(runDirectory);
  await fs.mkdir(agentData.sessions, { recursive: true });

  for (const filename of CONTROL_RUN_FILES_TO_CLEAN) {
    await fs.rm(path.join(runDirectory, filename), { force: true });
  }

  return {
    agentData,
    runDirectory,
    currentJson: path.join(agentData.control, 'current.json'),
    requestJson: path.join(runDirectory, 'request.json'),
    lifecycleEventsJsonl: path.join(runDirectory, LIFECYCLE_EVENTS_FILE_NAME),
  };
}

export async function writeRunControlFiles(input: WriteRunControlFilesInput): Promise<WrittenRunControlFiles> {
  const paths = await initializeRunControlDirectory(input.dataDir, input.agent.id, input.run.id);
  const deadlineAt = toIsoString(input.deadlineAt);
  const branchName = input.branchName ?? input.agent.branchName;
  const pathContract: ControlPathContract = {
    repo: WORKER_REPO_PATH,
    control: WORKER_CONTROL_MOUNT_PATH,
    sessions: WORKER_SESSION_MOUNT_PATH,
  };
  const repo = {
    url: input.agent.repoUrl,
    startingRef: input.resolvedStartingRef,
  };
  const current: CurrentControlFile = {
    protocolVersion: CONTROL_PROTOCOL_VERSION,
    agentId: input.agent.id,
    runId: input.run.id,
    coldStart: input.coldStart,
    deadlineAt,
    repo,
    ...(branchName === undefined ? {} : { branchName }),
    branchIsExplicit: input.agent.branchIsExplicit,
    baseCommit: input.baseCommit,
    ...(input.agent.setupCommand === undefined ? {} : { setupCommand: input.agent.setupCommand }),
    paths: pathContract,
  };
  const request: RunRequestControlFile = {
    protocolVersion: CONTROL_PROTOCOL_VERSION,
    agentId: input.agent.id,
    runId: input.run.id,
    prompt: { text: input.run.promptText },
    model: input.agent.model,
    coldStart: input.coldStart,
    deadlineAt,
    repo,
    ...(branchName === undefined ? {} : { branchName }),
    branchIsExplicit: input.agent.branchIsExplicit,
    baseCommit: input.baseCommit,
    createdAt: input.run.createdAt,
  };

  await atomicWriteJsonFile(paths.requestJson, request);
  await atomicWriteJsonFile(paths.currentJson, current);

  return { paths, current, request };
}

export async function atomicWriteJsonFile(filePath: string, value: unknown): Promise<void> {
  const directory = path.dirname(filePath);
  await fs.mkdir(directory, { recursive: true });

  const temporaryPath = path.join(directory, `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${crypto.randomUUID()}.tmp`);
  let shouldRemoveTemporary = true;
  const handle = await fs.open(temporaryPath, 'wx', 0o644);

  try {
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }

  try {
    await chmodWorkerReadable(temporaryPath);
    await fs.rename(temporaryPath, filePath);
    shouldRemoveTemporary = false;
    await chmodWorkerReadable(filePath);
    await fsyncDirectoryBestEffort(directory);
  } finally {
    if (shouldRemoveTemporary) {
      await fs.rm(temporaryPath, { force: true });
    }
  }
}

class DockerWorkspacePreparer implements WorkspacePreparer {
  private readonly config: AppConfig;
  private readonly repositories: PersistenceRepositories;
  private readonly workerManager: DockerWorkerManager;
  private readonly now: () => Date;

  constructor(options: WorkspacePreparerOptions) {
    this.config = options.config;
    this.repositories = options.repositories;
    this.workerManager = options.workerManager;
    this.now = options.now ?? (() => new Date());
  }

  async prepareColdFirstRun(input: PrepareColdRunInput): Promise<PreparedWorkspace> {
    const repo = parseGitHubRepoUrl(input.agent.repoUrl);
    const gitAuth = this.gitAuthForAgent(input.agent.id);

    await this.cleanWorkspace(input.workerContainerId);
    await this.runGit(input.workerContainerId, ['clone', '--origin', 'origin', '--', repo.cloneUrl, WORKER_REPO_PATH], gitAuth, {
      phase: 'git_clone',
      code: 'git_clone_failed',
      message: `Failed to clone GitHub repository ${repo.repoWithOwner}`,
      retryable: true,
      workingDir: WORKER_WORKSPACE_PATH,
    });
    await this.runGit(input.workerContainerId, ['remote', 'set-url', 'origin', repo.cloneUrl], gitAuth, {
      phase: 'git_clone',
      code: 'git_clone_failed',
      message: `Failed to normalize Git remote for ${repo.repoWithOwner}`,
      retryable: true,
    });

    const resolvedStartingRef = input.agent.startingRef ?? (await this.resolveDefaultBranch(input.workerContainerId, gitAuth));
    const baseCommit = await this.resolveStartingCommit(input.workerContainerId, gitAuth, resolvedStartingRef, input.agent.startingRef !== undefined);
    await this.runGit(input.workerContainerId, ['checkout', '--detach', baseCommit], gitAuth, {
      phase: 'git_checkout',
      code: 'git_starting_ref_not_found',
      message: `Failed to check out starting ref ${resolvedStartingRef}`,
      retryable: false,
    });

    const updatedAgent = this.repositories.agents.updateGitMetadata(input.agent.id, {
      resolvedStartingRef,
      baseCommit,
    });
    if (updatedAgent === undefined) {
      throw new Error(`Agent disappeared while preparing workspace: ${input.agent.id}`);
    }

    const controlFiles = await writeRunControlFiles({
      dataDir: this.config.dataDir,
      agent: updatedAgent,
      run: input.run,
      coldStart: true,
      deadlineAt: this.deadlineAt(input.agent, input.deadlineAt),
      resolvedStartingRef,
      baseCommit,
      branchName: updatedAgent.branchName,
    });

    return {
      agent: updatedAgent,
      run: input.run,
      repo,
      resolvedStartingRef,
      baseCommit,
      checkoutCommit: baseCommit,
      branchName: updatedAgent.branchName,
      coldStart: true,
      followUp: false,
      gitAuthTokenSource: gitAuth.tokenSource,
      controlFiles,
    };
  }

  async prepareColdFollowUp(input: PrepareColdRunInput): Promise<PreparedWorkspace> {
    const repo = parseGitHubRepoUrl(input.agent.repoUrl);
    const gitAuth = this.gitAuthForAgent(input.agent.id);
    const branchName = input.agent.branchName;
    const baseCommit = input.agent.baseCommit;
    const resolvedStartingRef = input.agent.resolvedStartingRef ?? input.agent.startingRef;

    if (branchName === undefined || baseCommit === undefined || resolvedStartingRef === undefined) {
      throw new GitWorkspaceError({
        code: 'git_followup_state_missing',
        message: 'Cold follow-up requires stored branch name, resolved starting ref, and base commit',
        phase: 'git_checkout',
        retryable: false,
        details: {
          hasBranchName: branchName !== undefined,
          hasBaseCommit: baseCommit !== undefined,
          hasResolvedStartingRef: resolvedStartingRef !== undefined,
        },
      });
    }

    await this.cleanWorkspace(input.workerContainerId);
    await this.runGit(input.workerContainerId, ['clone', '--origin', 'origin', '--', repo.cloneUrl, WORKER_REPO_PATH], gitAuth, {
      phase: 'git_clone',
      code: 'git_clone_failed',
      message: `Failed to clone GitHub repository ${repo.repoWithOwner}`,
      retryable: true,
      workingDir: WORKER_WORKSPACE_PATH,
    });
    await this.runGit(input.workerContainerId, ['remote', 'set-url', 'origin', repo.cloneUrl], gitAuth, {
      phase: 'git_clone',
      code: 'git_clone_failed',
      message: `Failed to normalize Git remote for ${repo.repoWithOwner}`,
      retryable: true,
    });

    const remoteBranchRef = `refs/remotes/origin/${branchName}`;
    const remoteBranch = await this.tryResolveCommit(input.workerContainerId, gitAuth, `${remoteBranchRef}^{commit}`);
    const checkedOutRemoteBranch = remoteBranch !== undefined;
    const checkoutStartPoint = remoteBranch ?? baseCommit;

    await this.runGit(input.workerContainerId, ['checkout', '-B', branchName, checkoutStartPoint], gitAuth, {
      phase: 'git_checkout',
      code: 'git_followup_checkout_failed',
      message: checkedOutRemoteBranch
        ? `Failed to check out remote working branch ${branchName}`
        : `Failed to recreate local working branch ${branchName} from stored base commit`,
      retryable: false,
    });
    if (checkedOutRemoteBranch) {
      await this.runGit(input.workerContainerId, ['branch', `--set-upstream-to=origin/${branchName}`, branchName], gitAuth, {
        phase: 'git_checkout',
        code: 'git_followup_checkout_failed',
        message: `Failed to set upstream for remote working branch ${branchName}`,
        retryable: false,
      });
    }
    const checkoutCommit = await this.resolveHeadCommit(input.workerContainerId, gitAuth);

    const controlFiles = await writeRunControlFiles({
      dataDir: this.config.dataDir,
      agent: input.agent,
      run: input.run,
      coldStart: true,
      deadlineAt: this.deadlineAt(input.agent, input.deadlineAt),
      resolvedStartingRef,
      baseCommit,
      branchName,
    });

    return {
      agent: input.agent,
      run: input.run,
      repo,
      resolvedStartingRef,
      baseCommit,
      checkoutCommit,
      branchName,
      coldStart: true,
      followUp: true,
      checkedOutRemoteBranch,
      gitAuthTokenSource: gitAuth.tokenSource,
      controlFiles,
    };
  }

  private gitAuthForAgent(agentId: string): GitAuthEnvironment {
    return buildGitAuthEnvironment({
      agentEnvVars: this.repositories.envVars.decryptForAgent(agentId),
      serverGithubToken: this.config.githubToken,
      askPassPath: WORKER_GIT_ASKPASS_PATH,
    });
  }

  private async cleanWorkspace(containerId: string): Promise<void> {
    const command = ['bash', '-lc', `rm -rf ${shellQuote(WORKER_REPO_PATH)} && mkdir -p ${shellQuote(WORKER_WORKSPACE_PATH)}`];
    const result = await this.workerManager.exec(containerId, command, { maxOutputBytes: DEFAULT_GIT_OUTPUT_BYTES });
    if (result.exitCode !== 0) {
      throw new GitWorkspaceError({
        code: 'git_workspace_cleanup_failed',
        message: 'Failed to clean worker repository directory before clone',
        phase: 'git_clone',
        retryable: true,
        details: execDetails(command, result),
      });
    }
  }

  private async resolveDefaultBranch(containerId: string, gitAuth: GitAuthEnvironment): Promise<string> {
    const result = await this.runGit(containerId, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], gitAuth, {
      phase: 'git_clone',
      code: 'git_default_branch_resolution_failed',
      message: 'Failed to resolve repository default branch from origin/HEAD',
      retryable: true,
    });
    const defaultRef = result.stdout.trim();
    if (!defaultRef.startsWith('origin/') || defaultRef.length <= 'origin/'.length) {
      throw new GitWorkspaceError({
        code: 'git_default_branch_resolution_failed',
        message: 'Repository default branch did not resolve to an origin branch',
        phase: 'git_clone',
        retryable: true,
        details: { defaultRef: gitAuth.redact(defaultRef) },
      });
    }

    return defaultRef.slice('origin/'.length);
  }

  private async resolveStartingCommit(
    containerId: string,
    gitAuth: GitAuthEnvironment,
    ref: string,
    explicit: boolean,
  ): Promise<string> {
    const candidates = ref.startsWith('refs/') || looksLikeFullCommitSha(ref) ? [ref] : [ref, `refs/remotes/origin/${ref}`, `refs/tags/${ref}`];

    for (const candidate of candidates) {
      const commit = await this.tryResolveCommit(containerId, gitAuth, `${candidate}^{commit}`);
      if (commit !== undefined) {
        return commit;
      }
    }

    throw new GitWorkspaceError({
      code: explicit ? 'git_starting_ref_not_found' : 'git_base_commit_resolution_failed',
      message: explicit ? `Starting ref was not found: ${ref}` : `Default branch commit was not found: ${ref}`,
      phase: 'git_checkout',
      retryable: false,
      details: { ref: gitAuth.redact(ref), candidates: candidates.map((candidate) => gitAuth.redact(candidate)) },
    });
  }

  private async tryResolveCommit(containerId: string, gitAuth: GitAuthEnvironment, ref: string): Promise<string | undefined> {
    const result = await this.workerManager.exec(containerId, ['git', 'rev-parse', '--verify', ref], {
      env: gitAuth.env,
      workingDir: WORKER_REPO_PATH,
      maxOutputBytes: DEFAULT_GIT_OUTPUT_BYTES,
    });

    if (result.exitCode !== 0) {
      return undefined;
    }

    const commit = result.stdout.trim().split('\n')[0]?.trim();
    return commit === undefined || commit.length === 0 ? undefined : commit;
  }

  private async resolveHeadCommit(containerId: string, gitAuth: GitAuthEnvironment): Promise<string> {
    const result = await this.runGit(containerId, ['rev-parse', 'HEAD'], gitAuth, {
      phase: 'git_checkout',
      code: 'git_followup_checkout_failed',
      message: 'Failed to resolve checked-out HEAD commit',
      retryable: false,
    });
    const commit = result.stdout.trim().split('\n')[0]?.trim();
    if (commit === undefined || commit.length === 0) {
      throw new GitWorkspaceError({
        code: 'git_followup_checkout_failed',
        message: 'Checked-out HEAD commit was empty',
        phase: 'git_checkout',
        retryable: false,
      });
    }

    return commit;
  }

  private async runGit(
    containerId: string,
    args: readonly string[],
    gitAuth: GitAuthEnvironment,
    error: {
      readonly phase: GitWorkspacePhase;
      readonly code: GitWorkspaceErrorCode;
      readonly message: string;
      readonly retryable: boolean;
      readonly workingDir?: string;
    },
  ): Promise<WorkerExecResult> {
    const command = ['git', ...args];
    const result = await this.workerManager.exec(containerId, command, {
      env: gitAuth.env,
      workingDir: error.workingDir ?? WORKER_REPO_PATH,
      maxOutputBytes: DEFAULT_GIT_OUTPUT_BYTES,
    });

    if (result.exitCode !== 0) {
      throw new GitWorkspaceError({
        code: error.code,
        message: error.message,
        phase: error.phase,
        retryable: error.retryable,
        details: execDetails(command, result, gitAuth),
      });
    }

    return result;
  }

  private deadlineAt(agent: AgentRecord, explicitDeadlineAt: Date | string | undefined): string {
    if (explicitDeadlineAt !== undefined) {
      return toIsoString(explicitDeadlineAt);
    }

    const limits = resolveWorkerResourceLimits(agent.resourceLimits, this.config);
    return new Date(this.now().getTime() + limits.runTimeoutSeconds * 1000).toISOString();
  }
}

function parseLifecycleEventLine(line: string): LifecycleEventRecord {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line) as unknown;
  } catch (error) {
    throw new LifecycleEventParseError(`Invalid lifecycle event JSON: ${(error as Error).message}`, line);
  }

  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new LifecycleEventParseError('Lifecycle event JSON line must be an object', line);
  }

  return parsed as LifecycleEventRecord;
}

async function readOptionalFile(filePath: string): Promise<Buffer | undefined> {
  try {
    return await fs.readFile(filePath);
  } catch (error) {
    if (isNodeErrorWithCode(error, 'ENOENT')) {
      return undefined;
    }

    throw error;
  }
}

async function chmodWorkerReadable(filePath: string): Promise<void> {
  await fs.chmod(filePath, 0o644).catch(() => undefined);
  await fs.chown(filePath, WORKER_UID, WORKER_GID).catch(() => undefined);
  await fs.chmod(filePath, 0o644).catch(() => undefined);
}

async function prepareWorkerWritableDirectory(directory: string): Promise<void> {
  await fs.mkdir(directory, { recursive: true });
  try {
    await fs.chown(directory, WORKER_UID, WORKER_GID);
    await fs.chmod(directory, 0o770);
  } catch {
    await fs.chmod(directory, 0o777);
  }
}

async function fsyncDirectoryBestEffort(directory: string): Promise<void> {
  let handle: FileHandle | undefined;
  try {
    handle = await fs.open(directory, 'r');
    await handle.sync();
  } catch {
    // Directory fsync is a best-effort durability improvement and may not be supported everywhere.
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

function toIsoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : value;
}

function execDetails(command: readonly string[], result: WorkerExecResult, gitAuth?: GitAuthEnvironment): Record<string, unknown> {
  const redact = gitAuth?.redact ?? ((value: string) => value);
  return {
    command,
    exitCode: result.exitCode,
    stdout: redact(result.stdout),
    stderr: redact(result.stderr),
    stdoutTruncated: result.stdoutTruncated,
    stderrTruncated: result.stderrTruncated,
    gitAuth: gitAuth === undefined ? undefined : { tokenSource: gitAuth.tokenSource, env: gitAuth.redactedEnv },
  };
}

function looksLikeFullCommitSha(value: string): boolean {
  return /^[0-9a-f]{40}$/i.test(value);
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

function isNodeErrorWithCode(error: unknown, code: string): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === code;
}
