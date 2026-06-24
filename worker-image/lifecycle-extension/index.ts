import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';

export const PROTOCOL_VERSION = 1;
export const EXTENSION_VERSION = '0.2.0';
export const DEFAULT_CONTROL_DIR = '/pi-cloud/agent/control';
export const DEFAULT_REPO_DIR = '/workspace/repo';
export const DEFAULT_SESSION_DIR = '/pi-cloud/agent/sessions';
export const BRANCH_PREFIX = 'pi';
export const FALLBACK_BRANCH_SLUG = 'work';
export const SETUP_LOG_MAX_BYTES = 64 * 1024;
export const GIT_OUTPUT_MAX_BYTES = 32 * 1024;
export const MODEL_HELPER_TIMEOUT_MS = 20_000;
export const MODEL_HELPER_PROMPT_MAX_BYTES = 12 * 1024;
export const FINALIZATION_RUN_TRAILER = 'Pi-Cloud-Run';

const STOP_WORDS = new Set([
  'a',
  'an',
  'and',
  'are',
  'as',
  'at',
  'be',
  'by',
  'for',
  'from',
  'in',
  'into',
  'is',
  'it',
  'of',
  'on',
  'or',
  'please',
  'the',
  'this',
  'to',
  'with',
]);

export type LifecyclePhase = 'startup' | 'branch_preparation' | 'setup' | 'agent' | 'git_finalization';
export type LifecycleLevel = 'debug' | 'info' | 'warn' | 'error';

export interface ExecOptions {
  readonly signal?: AbortSignal;
  readonly timeout?: number;
  readonly cwd?: string;
}

export interface ExecResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly code: number;
  readonly killed: boolean;
}

export interface PiCloudModelInfo {
  readonly provider?: string;
  readonly id?: string;
}

export interface PiCloudExtensionContext {
  readonly cwd: string;
  readonly model?: PiCloudModelInfo;
  readonly signal?: AbortSignal;
}

export interface SessionStartEvent {
  readonly reason?: string;
  readonly previousSessionFile?: string;
}

export interface InputEvent {
  readonly text: string;
  readonly source?: string;
  readonly streamingBehavior?: string;
}

export interface BeforeAgentStartEvent {
  readonly prompt: string;
  readonly systemPrompt: string;
}

export interface AgentEndEvent {
  readonly messages?: readonly unknown[];
}

export type InputEventResult = { readonly action: 'continue' } | { readonly action: 'handled' };

export interface BeforeAgentStartResult {
  readonly message?: {
    readonly customType: string;
    readonly content: string;
    readonly display: boolean;
    readonly details?: unknown;
  };
  readonly systemPrompt?: string;
}

export interface PiCloudExtensionAPI {
  on(event: 'session_start', handler: (event: SessionStartEvent, ctx: PiCloudExtensionContext) => void | Promise<void>): void;
  on(event: 'input', handler: (event: InputEvent, ctx: PiCloudExtensionContext) => InputEventResult | Promise<InputEventResult>): void;
  on(
    event: 'before_agent_start',
    handler: (event: BeforeAgentStartEvent, ctx: PiCloudExtensionContext) => BeforeAgentStartResult | Promise<BeforeAgentStartResult | void> | void,
  ): void;
  on(event: 'agent_end', handler: (event: AgentEndEvent, ctx: PiCloudExtensionContext) => void | Promise<void>): void;
  exec(command: string, args: string[], options?: ExecOptions): Promise<ExecResult>;
  appendEntry(customType: string, data?: unknown): void;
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
  readonly branchIsExplicit?: boolean;
  readonly baseCommit: string;
  readonly setupCommand?: string;
  readonly paths: {
    readonly repo: string;
    readonly control: string;
    readonly sessions: string;
  };
}

export interface StopSignalFile {
  readonly protocolVersion?: number;
  readonly runId?: string;
  readonly agentId?: string;
  readonly reason?: 'cancelled' | 'timeout' | string;
  readonly ts?: string;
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
  readonly branchIsExplicit?: boolean;
  readonly baseCommit: string;
  readonly createdAt: string;
}

export interface RunContext {
  readonly controlDir: string;
  readonly repoDir: string;
  readonly sessionsDir: string;
  readonly runDir: string;
  readonly current: CurrentControlFile;
  readonly request: RunRequestControlFile;
}

export interface LifecycleEventRecord {
  readonly ts: string;
  readonly runId: string;
  readonly phase: LifecyclePhase;
  readonly level: LifecycleLevel;
  readonly message: string;
  readonly details?: unknown;
}

export interface LifecycleErrorPayload {
  readonly code: string;
  readonly message: string;
  readonly phase: LifecyclePhase;
  readonly retryable: boolean;
  readonly details?: unknown;
}

export interface LifecycleErrorFile extends LifecycleErrorPayload {
  readonly ts: string;
  readonly runId: string;
  readonly protocolVersion: number;
}

export interface TruncatedText {
  readonly text: string;
  readonly truncated: boolean;
  readonly bytes: number;
  readonly maxBytes: number;
}

export interface BranchMetadata {
  readonly protocolVersion: number;
  readonly runId: string;
  readonly agentId: string;
  readonly branchName: string;
  readonly explicit: boolean;
  readonly generated: boolean;
  readonly slug?: string;
  readonly suffix?: string;
  readonly baseCommit: string;
  readonly startingRef: string;
  readonly repoUrl: string;
  readonly headCommit: string;
  readonly checkedOutAt: string;
  readonly localBranchExistedBeforeCheckout: boolean;
  readonly remoteBranchExistedBeforeCheckout: boolean;
  readonly modelSlugAttempted: boolean;
  readonly modelSlugUsed: boolean;
  readonly fallbackSlug?: string;
  readonly idempotent?: boolean;
}

export interface SetupResultFile {
  readonly protocolVersion: number;
  readonly runId: string;
  readonly skipped: boolean;
  readonly reason?: string;
  readonly command?: string;
  readonly success?: boolean;
  readonly exitCode?: number;
  readonly killed?: boolean;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly durationMs: number;
  readonly stdout?: TruncatedText;
  readonly stderr?: TruncatedText;
}

export interface FinalizationResultFile {
  readonly protocolVersion: number;
  readonly runId: string;
  readonly branchName: string;
  readonly success: boolean;
  readonly noChanges: boolean;
  readonly baseCommit: string;
  readonly headCommit: string;
  readonly commitSha?: string;
  readonly commitMessage?: string;
  readonly pushed?: boolean;
  readonly remote?: string;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly durationMs: number;
  readonly statusPorcelain?: string;
  readonly idempotent?: boolean;
  readonly error?: LifecycleErrorPayload;
  readonly push?: {
    readonly exitCode: number;
    readonly stdout: TruncatedText;
    readonly stderr: TruncatedText;
  };
}

export interface ExplicitBranchConflictInput {
  readonly branchName: string;
  readonly currentBranch?: string;
  readonly localExists: boolean;
  readonly remoteExists: boolean;
}

export interface ExplicitBranchConflict {
  readonly code: 'git_branch_conflict';
  readonly phase: 'branch_preparation';
  readonly branchName: string;
  readonly sources: readonly ('local' | 'remote')[];
}

export default function piCloudLifecycleExtension(pi: PiCloudExtensionAPI): void {
  pi.on('session_start', async (_event, ctx) => {
    const controlDir = getControlDir();
    const bootId = process.env.PI_CLOUD_WORKER_BOOT_ID ?? '';
    await writeJsonAtomic(path.join(controlDir, 'lifecycle-loaded.json'), {
      bootId,
      protocolVersion: PROTOCOL_VERSION,
      extensionVersion: EXTENSION_VERSION,
      cwd: ctx.cwd,
    });
    appendBreadcrumb(pi, {
      phase: 'startup',
      level: 'info',
      message: 'Pi Cloud lifecycle extension loaded',
      details: { bootId, cwd: ctx.cwd, protocolVersion: PROTOCOL_VERSION, extensionVersion: EXTENSION_VERSION },
    });
  });

  pi.on('input', async (_event, ctx) => {
    let runContext: RunContext | undefined;
    try {
      runContext = await loadRunContextIfAvailable();
    } catch (error) {
      await writeBestEffortLifecycleError(error, 'branch_preparation');
      return { action: 'handled' };
    }
    if (runContext === undefined) {
      return { action: 'continue' };
    }

    const stopSignal = await readStopSignal(runContext);
    if (stopSignal !== undefined) {
      await appendLifecycleEvent(runContext, 'agent', 'warn', 'stop signal observed before main agent prompt; suppressing execution', {
        reason: stopSignal.reason,
      });
      appendBreadcrumb(pi, {
        runId: runContext.current.runId,
        phase: 'agent',
        level: 'warn',
        message: 'prompt handled because stop signal was present',
        details: { reason: stopSignal.reason },
      });
      return { action: 'handled' };
    }

    const existingError = await readJsonIfExists<LifecycleErrorFile>(pathsForRun(runContext).errorJson);
    if (existingError !== undefined && (existingError.phase === 'branch_preparation' || existingError.phase === 'setup')) {
      await appendLifecycleEvent(runContext, 'agent', 'warn', 'preflight already failed; suppressing main agent prompt', {
        code: existingError.code,
        phase: existingError.phase,
      });
      appendBreadcrumb(pi, {
        runId: runContext.current.runId,
        phase: 'agent',
        level: 'warn',
        message: 'preflight already failed; prompt handled',
        details: { code: existingError.code, phase: existingError.phase },
      });
      return { action: 'handled' };
    }

    try {
      await appendLifecycleEvent(runContext, 'branch_preparation', 'info', 'starting Pi Cloud preflight');
      await ensureBranchPrepared(pi, ctx, runContext);
      await ensureSetupCompleted(pi, ctx, runContext);
      await appendLifecycleEvent(runContext, 'agent', 'info', 'Pi Cloud preflight complete; continuing to main agent');
      return { action: 'continue' };
    } catch (error) {
      const payload = lifecycleErrorPayload(error, 'branch_preparation');
      await writeLifecycleError(runContext, payload);
      await appendLifecycleEvent(runContext, payload.phase, 'error', payload.message, {
        code: payload.code,
        retryable: payload.retryable,
        details: payload.details,
      });
      appendBreadcrumb(pi, {
        runId: runContext.current.runId,
        phase: payload.phase,
        level: 'error',
        message: payload.message,
        details: { code: payload.code, retryable: payload.retryable },
      });
      return { action: 'handled' };
    }
  });

  pi.on('before_agent_start', async (event) => {
    const runContext = await loadRunContextIfAvailable().catch(() => undefined);
    if (runContext === undefined) {
      return undefined;
    }

    const instruction = piCloudAgentInstruction(runContext.current.runId);
    await appendLifecycleEvent(runContext, 'agent', 'info', 'injecting Pi Cloud Git instructions for main agent');
    appendBreadcrumb(pi, {
      runId: runContext.current.runId,
      phase: 'agent',
      level: 'info',
      message: 'injected main-agent Git safety instructions',
    });

    return {
      message: {
        customType: 'pi-cloud',
        content: instruction,
        display: true,
        details: { runId: runContext.current.runId, phase: 'agent_instructions' },
      },
      systemPrompt: `${event.systemPrompt}\n\n${instruction}`,
    };
  });

  pi.on('agent_end', async (_event, ctx) => {
    let runContext: RunContext | undefined;
    try {
      runContext = await loadRunContextIfAvailable();
    } catch (error) {
      await writeBestEffortLifecycleError(error, 'git_finalization');
      return;
    }
    if (runContext === undefined) {
      return;
    }

    const stopSignal = await readStopSignal(runContext);
    if (stopSignal !== undefined) {
      await appendLifecycleEvent(runContext, 'git_finalization', 'warn', 'skipping Git finalization because the Run was stopped before finalization', {
        reason: stopSignal.reason,
      });
      appendBreadcrumb(pi, {
        runId: runContext.current.runId,
        phase: 'git_finalization',
        level: 'warn',
        message: 'Git finalization skipped because stop signal was present',
        details: { reason: stopSignal.reason },
      });
      return;
    }

    try {
      await finalizeGit(pi, ctx, runContext);
    } catch (error) {
      const payload = lifecycleErrorPayload(error, 'git_finalization');
      await writeLifecycleError(runContext, payload);
      await appendLifecycleEvent(runContext, 'git_finalization', 'error', payload.message, {
        code: payload.code,
        retryable: payload.retryable,
        details: payload.details,
      });
      appendBreadcrumb(pi, {
        runId: runContext.current.runId,
        phase: 'git_finalization',
        level: 'error',
        message: payload.message,
        details: { code: payload.code, retryable: payload.retryable },
      });
    }
  });
}

export function deterministicBranchSlug(text: string | undefined): string {
  const words = normalizeTextWords(text ?? '').filter((word) => !STOP_WORDS.has(word));
  return sanitizeBranchSlug(words.slice(0, 5).join('-'));
}

export function sanitizeBranchSlug(value: string): string {
  const normalized = value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 48)
    .replace(/-$/g, '');

  return normalized.length === 0 ? FALLBACK_BRANCH_SLUG : normalized;
}

export function sanitizeModelGeneratedSlug(value: string): string | undefined {
  const firstLine = stripMarkdownFences(value)
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (firstLine === undefined) {
    return undefined;
  }

  const unquoted = firstLine.replace(/^['"]|['"]$/g, '');
  const withoutPrefix = unquoted.replace(/^refs\/heads\//, '').replace(/^pi\//, '');
  const sanitized = sanitizeBranchSlug(withoutPrefix);
  return sanitized === FALLBACK_BRANCH_SLUG && normalizeTextWords(withoutPrefix).length === 0 ? undefined : sanitized;
}

export function deterministicBranchSuffix(runId: string, attempt = 0): string {
  const withoutPrefix = runId.replace(/^run-/, '');
  const cleaned = withoutPrefix.replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
  const base = (cleaned.length === 0 ? crypto.createHash('sha256').update(runId).digest('hex') : cleaned).slice(-8);
  return attempt === 0 ? base : `${base}${attempt + 1}`;
}

export function deterministicCommitMessage(input: { readonly runId: string; readonly promptText?: string }): string {
  const slug = deterministicBranchSlug(input.promptText);
  const words = slug === FALLBACK_BRANCH_SLUG ? ['Update', 'workspace'] : slug.split('-').map(capitalizeWord);
  const subject = words.join(' ');
  return truncateCommitSubject(subject.length === 0 ? `Update workspace for ${input.runId}` : subject);
}

export function sanitizeCommitSubject(value: string): string | undefined {
  const firstLine = stripMarkdownFences(value)
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (firstLine === undefined) {
    return undefined;
  }

  const cleaned = firstLine
    .replace(/^[-*]\s+/, '')
    .replace(/^commit message:\s*/i, '')
    .replace(/^['"]|['"]$/g, '')
    .trim();
  if (cleaned.length === 0) {
    return undefined;
  }

  return truncateCommitSubject(cleaned);
}

export function detectExplicitBranchConflict(input: ExplicitBranchConflictInput): ExplicitBranchConflict | undefined {
  if (input.currentBranch === input.branchName) {
    return undefined;
  }

  const sources: ('local' | 'remote')[] = [];
  if (input.localExists) {
    sources.push('local');
  }
  if (input.remoteExists) {
    sources.push('remote');
  }

  if (sources.length === 0) {
    return undefined;
  }

  return {
    code: 'git_branch_conflict',
    phase: 'branch_preparation',
    branchName: input.branchName,
    sources,
  };
}

export function buildExplicitBranchConflictError(conflict: ExplicitBranchConflict): LifecycleErrorPayload {
  return {
    code: conflict.code,
    message: `Working branch already exists: ${conflict.branchName}`,
    phase: conflict.phase,
    retryable: false,
    details: { branchName: conflict.branchName, sources: conflict.sources },
  };
}

export function shouldSkipBranchPreparation(existingBranchJson: unknown, runId: string): boolean {
  if (existingBranchJson === null || typeof existingBranchJson !== 'object' || Array.isArray(existingBranchJson)) {
    return false;
  }

  const record = existingBranchJson as Record<string, unknown>;
  return record.runId === runId && typeof record.branchName === 'string' && record.branchName.length > 0;
}

export function truncateText(value: string, maxBytes: number): TruncatedText {
  const redacted = redactSecrets(value);
  const buffer = Buffer.from(redacted, 'utf8');
  if (buffer.length <= maxBytes) {
    return { text: redacted, truncated: false, bytes: buffer.length, maxBytes };
  }

  const tail = buffer.subarray(buffer.length - maxBytes).toString('utf8');
  return {
    text: `[truncated to last ${maxBytes} bytes]\n${tail}`,
    truncated: true,
    bytes: buffer.length,
    maxBytes,
  };
}

async function ensureBranchPrepared(pi: PiCloudExtensionAPI, ctx: PiCloudExtensionContext, runContext: RunContext): Promise<BranchMetadata> {
  const runPaths = pathsForRun(runContext);
  const existingBranchJson = await readJsonIfExists<unknown>(runPaths.branchJson);
  if (shouldSkipBranchPreparation(existingBranchJson, runContext.current.runId)) {
    const existing = existingBranchJson as BranchMetadata;
    await appendLifecycleEvent(runContext, 'branch_preparation', 'info', 'branch metadata already exists; skipping duplicate branch preparation', {
      branchName: existing.branchName,
    });
    appendBreadcrumb(pi, {
      runId: runContext.current.runId,
      phase: 'branch_preparation',
      level: 'info',
      message: 'branch preparation skipped because branch.json already exists',
      details: { branchName: existing.branchName },
    });
    return { ...existing, idempotent: true };
  }

  await validateGitBranchNameIfPresent(pi, runContext.current.branchName, runContext.repoDir, ctx.signal);

  const currentBranch = await currentGitBranch(pi, runContext.repoDir, ctx.signal);
  const requestedBranchName = normalizeOptionalString(runContext.current.branchName);
  let branchName: string;
  let explicit = false;
  let generated = false;
  let slug: string | undefined;
  let suffix: string | undefined;
  let modelSlugAttempted = false;
  let modelSlugUsed = false;
  let fallbackSlug: string | undefined;
  let localBranchExistedBeforeCheckout = false;
  let remoteBranchExistedBeforeCheckout = false;

  if (requestedBranchName !== undefined) {
    explicit = runContext.current.branchIsExplicit ?? true;
    branchName = requestedBranchName;
    localBranchExistedBeforeCheckout = await gitRefExists(pi, `refs/heads/${branchName}`, runContext.repoDir, ctx.signal);
    remoteBranchExistedBeforeCheckout = await gitRefExists(pi, `refs/remotes/origin/${branchName}`, runContext.repoDir, ctx.signal);
    if (explicit) {
      const conflict = detectExplicitBranchConflict({
        branchName,
        currentBranch,
        localExists: localBranchExistedBeforeCheckout,
        remoteExists: remoteBranchExistedBeforeCheckout,
      });
      if (conflict !== undefined) {
        throw new LifecycleError(buildExplicitBranchConflictError(conflict));
      }
    }
  } else {
    generated = true;
    modelSlugAttempted = true;
    const modelSlug = await tryGenerateBranchSlugWithModel(pi, ctx, runContext);
    fallbackSlug = deterministicBranchSlug(runContext.request.prompt.text);
    slug = modelSlug ?? fallbackSlug;
    modelSlugUsed = modelSlug !== undefined;

    let selectedBranch: string | undefined;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const candidateSuffix = deterministicBranchSuffix(runContext.current.runId, attempt);
      const candidate = `${BRANCH_PREFIX}/${slug}-${candidateSuffix}`;
      const localExists = await gitRefExists(pi, `refs/heads/${candidate}`, runContext.repoDir, ctx.signal);
      const remoteExists = await gitRefExists(pi, `refs/remotes/origin/${candidate}`, runContext.repoDir, ctx.signal);
      if (!localExists && !remoteExists) {
        selectedBranch = candidate;
        suffix = candidateSuffix;
        localBranchExistedBeforeCheckout = localExists;
        remoteBranchExistedBeforeCheckout = remoteExists;
        break;
      }

      await appendLifecycleEvent(runContext, 'branch_preparation', 'warn', 'auto-generated branch name conflicted; retrying with a new suffix', {
        branchName: candidate,
        attempt,
        localExists,
        remoteExists,
      });
    }

    if (selectedBranch === undefined) {
      throw new LifecycleError({
        code: 'git_branch_conflict',
        message: 'Failed to find a non-conflicting generated working branch name',
        phase: 'branch_preparation',
        retryable: true,
        details: { slug, runId: runContext.current.runId },
      });
    }

    branchName = selectedBranch;
  }

  await appendLifecycleEvent(runContext, 'branch_preparation', 'info', 'checking out Pi Cloud working branch', {
    branchName,
    explicit,
    generated,
  });

  if (currentBranch !== branchName) {
    const startPoint = !explicit && remoteBranchExistedBeforeCheckout ? `refs/remotes/origin/${branchName}` : runContext.current.baseCommit;
    const checkoutArgs = !explicit && localBranchExistedBeforeCheckout ? ['checkout', branchName] : ['checkout', '-B', branchName, startPoint];
    await gitOrThrow(pi, checkoutArgs, runContext.repoDir, ctx.signal, {
      code: 'git_branch_checkout_failed',
      phase: 'branch_preparation',
      message: `Failed to check out working branch ${branchName}`,
      retryable: false,
    });
  }

  const headCommit = await gitStdoutOrThrow(pi, ['rev-parse', 'HEAD'], runContext.repoDir, ctx.signal, {
    code: 'git_branch_checkout_failed',
    phase: 'branch_preparation',
    message: 'Failed to resolve working branch HEAD',
    retryable: false,
  });

  const metadata: BranchMetadata = {
    protocolVersion: PROTOCOL_VERSION,
    runId: runContext.current.runId,
    agentId: runContext.current.agentId,
    branchName,
    explicit,
    generated,
    ...(slug === undefined ? {} : { slug }),
    ...(suffix === undefined ? {} : { suffix }),
    baseCommit: runContext.current.baseCommit,
    startingRef: runContext.current.repo.startingRef,
    repoUrl: runContext.current.repo.url,
    headCommit: firstLine(headCommit),
    checkedOutAt: new Date().toISOString(),
    localBranchExistedBeforeCheckout,
    remoteBranchExistedBeforeCheckout,
    modelSlugAttempted,
    modelSlugUsed,
    ...(fallbackSlug === undefined ? {} : { fallbackSlug }),
  };

  await writeJsonAtomic(runPaths.branchJson, metadata);
  await appendLifecycleEvent(runContext, 'branch_preparation', 'info', 'working branch prepared', { branchName });
  appendBreadcrumb(pi, {
    runId: runContext.current.runId,
    phase: 'branch_preparation',
    level: 'info',
    message: 'working branch prepared',
    details: { branchName, explicit, generated },
  });
  return metadata;
}

async function ensureSetupCompleted(pi: PiCloudExtensionAPI, ctx: PiCloudExtensionContext, runContext: RunContext): Promise<SetupResultFile> {
  const runPaths = pathsForRun(runContext);
  const existing = await readJsonIfExists<SetupResultFile>(runPaths.setupJson);
  if (existing !== undefined && existing.runId === runContext.current.runId) {
    if (existing.skipped !== true && existing.success === false) {
      throw new LifecycleError({
        code: existing.killed === true ? 'setup_timeout' : 'setup_failed',
        message: existing.killed === true ? 'Setup command was killed before completion' : 'Setup command failed',
        phase: 'setup',
        retryable: false,
        details: { exitCode: existing.exitCode, killed: existing.killed, stdout: existing.stdout, stderr: existing.stderr },
      });
    }

    await appendLifecycleEvent(runContext, 'setup', 'info', 'setup metadata already exists; skipping duplicate setup execution', {
      skipped: existing.skipped,
      success: existing.success,
    });
    appendBreadcrumb(pi, {
      runId: runContext.current.runId,
      phase: 'setup',
      level: 'info',
      message: 'setup skipped because setup.json already exists',
    });
    return existing;
  }

  const startedAtDate = new Date();
  const command = normalizeOptionalString(runContext.current.setupCommand);
  if (!runContext.current.coldStart) {
    const result = setupSkippedResult(runContext.current.runId, startedAtDate, 'hot_container');
    await writeJsonAtomic(runPaths.setupJson, result);
    await appendLifecycleEvent(runContext, 'setup', 'info', 'setup skipped on hot container');
    return result;
  }

  if (command === undefined) {
    const result = setupSkippedResult(runContext.current.runId, startedAtDate, 'no_setup_command');
    await writeJsonAtomic(runPaths.setupJson, result);
    await appendLifecycleEvent(runContext, 'setup', 'info', 'no setup command configured');
    return result;
  }

  const remainingMs = millisecondsUntil(runContext.current.deadlineAt);
  if (remainingMs <= 0) {
    throw new LifecycleError({
      code: 'setup_deadline_exceeded',
      message: 'Run deadline expired before setup could start',
      phase: 'setup',
      retryable: false,
      details: { deadlineAt: runContext.current.deadlineAt },
    });
  }

  await appendLifecycleEvent(runContext, 'setup', 'info', 'running cold-container setup command');
  appendBreadcrumb(pi, {
    runId: runContext.current.runId,
    phase: 'setup',
    level: 'info',
    message: 'running setup command',
  });

  const scriptPath = path.join(runContext.runDir, '.setup-command.sh');
  const stdoutPath = path.join(runContext.runDir, '.setup.stdout.log');
  const stderrPath = path.join(runContext.runDir, '.setup.stderr.log');
  await fs.writeFile(scriptPath, `#!/usr/bin/env bash\nset -eo pipefail\ncd ${shellQuote(runContext.repoDir)}\n${command}\n`, { mode: 0o700 });
  await fs.chmod(scriptPath, 0o700).catch(() => undefined);

  const timeout = Math.max(1, remainingMs);
  const execStarted = new Date();
  const execResult = await pi.exec(
    'bash',
    ['-lc', `${shellQuote(scriptPath)} > ${shellQuote(stdoutPath)} 2> ${shellQuote(stderrPath)}`],
    { cwd: runContext.repoDir, signal: ctx.signal, timeout },
  );
  const finishedAtDate = new Date();
  const stdout = await readTailAsTruncatedText(stdoutPath, SETUP_LOG_MAX_BYTES);
  const stderr = await readTailAsTruncatedText(stderrPath, SETUP_LOG_MAX_BYTES);
  await fs.rm(scriptPath, { force: true }).catch(() => undefined);
  await fs.rm(stdoutPath, { force: true }).catch(() => undefined);
  await fs.rm(stderrPath, { force: true }).catch(() => undefined);

  const result: SetupResultFile = {
    protocolVersion: PROTOCOL_VERSION,
    runId: runContext.current.runId,
    skipped: false,
    command,
    success: execResult.code === 0,
    exitCode: execResult.code,
    killed: execResult.killed,
    startedAt: execStarted.toISOString(),
    finishedAt: finishedAtDate.toISOString(),
    durationMs: finishedAtDate.getTime() - execStarted.getTime(),
    stdout,
    stderr,
  };
  await writeJsonAtomic(runPaths.setupJson, result);

  if (execResult.code !== 0) {
    throw new LifecycleError({
      code: execResult.killed ? 'setup_timeout' : 'setup_failed',
      message: execResult.killed ? 'Setup command was killed before completion' : 'Setup command failed',
      phase: 'setup',
      retryable: false,
      details: { exitCode: execResult.code, killed: execResult.killed, stdout, stderr, deadlineAt: runContext.current.deadlineAt },
    });
  }

  await appendLifecycleEvent(runContext, 'setup', 'info', 'setup command completed successfully', {
    durationMs: result.durationMs,
    stdoutTruncated: stdout.truncated,
    stderrTruncated: stderr.truncated,
  });
  appendBreadcrumb(pi, {
    runId: runContext.current.runId,
    phase: 'setup',
    level: 'info',
    message: 'setup command completed successfully',
    details: { durationMs: result.durationMs },
  });
  return result;
}

async function finalizeGit(pi: PiCloudExtensionAPI, ctx: PiCloudExtensionContext, runContext: RunContext): Promise<FinalizationResultFile | undefined> {
  const runPaths = pathsForRun(runContext);
  const existing = await readJsonIfExists<FinalizationResultFile>(runPaths.finalizationJson);
  if (existing !== undefined && existing.runId === runContext.current.runId) {
    await appendLifecycleEvent(runContext, 'git_finalization', 'info', 'finalization metadata already exists; skipping duplicate finalization', {
      success: existing.success,
      noChanges: existing.noChanges,
      commitSha: existing.commitSha,
    });
    appendBreadcrumb(pi, {
      runId: runContext.current.runId,
      phase: 'git_finalization',
      level: 'info',
      message: 'finalization skipped because finalization.json already exists',
    });
    return existing;
  }

  const existingPreflightError = await readJsonIfExists<LifecycleErrorFile>(runPaths.errorJson);
  if (existingPreflightError !== undefined && (existingPreflightError.phase === 'branch_preparation' || existingPreflightError.phase === 'setup')) {
    await appendLifecycleEvent(runContext, 'git_finalization', 'warn', 'skipping finalization because preflight failed', {
      code: existingPreflightError.code,
      phase: existingPreflightError.phase,
    });
    return undefined;
  }

  const startedAt = new Date();
  await appendLifecycleEvent(runContext, 'git_finalization', 'info', 'starting Git finalization');
  appendBreadcrumb(pi, {
    runId: runContext.current.runId,
    phase: 'git_finalization',
    level: 'info',
    message: 'starting Git finalization',
  });

  const branchMetadata = await readJsonIfExists<BranchMetadata>(runPaths.branchJson);
  const branchName = branchMetadata?.branchName ?? runContext.current.branchName ?? (await currentGitBranch(pi, runContext.repoDir, ctx.signal));
  if (branchName === undefined || branchName.length === 0) {
    throw new LifecycleError({
      code: 'git_finalization_branch_missing',
      message: 'Cannot finalize Git changes because no working branch is checked out',
      phase: 'git_finalization',
      retryable: false,
      details: { hasBranchJson: branchMetadata !== undefined, branchName: runContext.current.branchName },
    });
  }

  const idempotentCommitSha = await headCommitForRun(pi, runContext, ctx.signal);
  if (idempotentCommitSha !== undefined) {
    const push = await pushBranch(pi, branchName, runContext.repoDir, ctx.signal);
    const headCommit = await resolveHeadCommit(pi, runContext.repoDir, ctx.signal);
    const finishedAt = new Date();
    const result: FinalizationResultFile = {
      protocolVersion: PROTOCOL_VERSION,
      runId: runContext.current.runId,
      branchName,
      success: push.exitCode === 0,
      noChanges: false,
      baseCommit: runContext.current.baseCommit,
      headCommit,
      commitSha: idempotentCommitSha,
      pushed: push.exitCode === 0,
      remote: `origin/${branchName}`,
      startedAt: startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
      durationMs: finishedAt.getTime() - startedAt.getTime(),
      idempotent: true,
      push,
    };
    await writeJsonAtomic(runPaths.finalizationJson, result);
    if (!result.success) {
      throw new LifecycleError({
        code: 'git_push_failed',
        message: `Failed to push working branch ${branchName}`,
        phase: 'git_finalization',
        retryable: true,
        details: { branchName, commitSha: idempotentCommitSha, push },
      });
    }
    await appendLifecycleEvent(runContext, 'git_finalization', 'info', 'existing run commit pushed successfully', {
      branchName,
      commitSha: idempotentCommitSha,
    });
    return result;
  }

  const statusPorcelain = await gitStdoutOrThrow(pi, ['status', '--porcelain=v1', '--untracked-files=all'], runContext.repoDir, ctx.signal, {
    code: 'git_status_failed',
    phase: 'git_finalization',
    message: 'Failed to inspect workspace changes',
    retryable: false,
  });
  const clean = statusPorcelain.trim().length === 0;

  if (clean) {
    const headCommit = await resolveHeadCommit(pi, runContext.repoDir, ctx.signal);
    const finishedAt = new Date();
    const result: FinalizationResultFile = {
      protocolVersion: PROTOCOL_VERSION,
      runId: runContext.current.runId,
      branchName,
      success: true,
      noChanges: true,
      baseCommit: runContext.current.baseCommit,
      headCommit,
      pushed: false,
      startedAt: startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
      durationMs: finishedAt.getTime() - startedAt.getTime(),
      statusPorcelain: '',
    };
    await writeJsonAtomic(runPaths.finalizationJson, result);
    await appendLifecycleEvent(runContext, 'git_finalization', 'info', 'workspace has no changes; no commit or push needed', {
      branchName,
      noChanges: true,
    });
    appendBreadcrumb(pi, {
      runId: runContext.current.runId,
      phase: 'git_finalization',
      level: 'info',
      message: 'workspace finalized with no changes',
      details: { branchName, noChanges: true },
    });
    return result;
  }

  let commitMessage: string;
  let commit: ExecResult;
  let commitSha: string;
  try {
    await configureGitAuthor(pi, runContext.repoDir, ctx.signal);
    commitMessage = await generateCommitMessage(pi, ctx, runContext, statusPorcelain);
    await gitOrThrow(pi, ['add', '-A'], runContext.repoDir, ctx.signal, {
      code: 'git_add_failed',
      phase: 'git_finalization',
      message: 'Failed to stage workspace changes',
      retryable: false,
    });

    commit = await gitOrThrow(
      pi,
      ['commit', '-m', commitMessage, '-m', `${FINALIZATION_RUN_TRAILER}: ${runContext.current.runId}`],
      runContext.repoDir,
      ctx.signal,
      {
        code: 'git_commit_failed',
        phase: 'git_finalization',
        message: 'Failed to create final Pi Cloud commit',
        retryable: false,
      },
    );
    commitSha = await resolveHeadCommit(pi, runContext.repoDir, ctx.signal);
  } catch (error) {
    const payload = lifecycleErrorPayload(error, 'git_finalization');
    const headCommit = (await gitStdoutOptional(pi, ['rev-parse', 'HEAD'], runContext.repoDir, ctx.signal))?.trim() ?? '';
    const failedAt = new Date();
    await writeJsonAtomic(runPaths.finalizationJson, {
      protocolVersion: PROTOCOL_VERSION,
      runId: runContext.current.runId,
      branchName,
      success: false,
      noChanges: false,
      baseCommit: runContext.current.baseCommit,
      headCommit,
      pushed: false,
      startedAt: startedAt.toISOString(),
      finishedAt: failedAt.toISOString(),
      durationMs: failedAt.getTime() - startedAt.getTime(),
      statusPorcelain: truncateText(statusPorcelain, GIT_OUTPUT_MAX_BYTES).text,
      error: payload,
    } satisfies FinalizationResultFile);
    throw error;
  }
  const push = await pushBranch(pi, branchName, runContext.repoDir, ctx.signal);
  const finishedAt = new Date();
  const result: FinalizationResultFile = {
    protocolVersion: PROTOCOL_VERSION,
    runId: runContext.current.runId,
    branchName,
    success: push.exitCode === 0,
    noChanges: false,
    baseCommit: runContext.current.baseCommit,
    headCommit: commitSha,
    commitSha,
    commitMessage,
    pushed: push.exitCode === 0,
    remote: `origin/${branchName}`,
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    durationMs: finishedAt.getTime() - startedAt.getTime(),
    statusPorcelain: truncateText(statusPorcelain, GIT_OUTPUT_MAX_BYTES).text,
    push,
  };
  await writeJsonAtomic(runPaths.finalizationJson, result);

  if (push.exitCode !== 0) {
    const payload: LifecycleErrorPayload = {
      code: 'git_push_failed',
      message: `Failed to push working branch ${branchName}`,
      phase: 'git_finalization',
      retryable: true,
      details: { branchName, commitSha, push },
    };
    await writeLifecycleError(runContext, payload);
    await writeJsonAtomic(runPaths.finalizationJson, { ...result, error: payload, success: false });
    throw new LifecycleError(payload);
  }

  await appendLifecycleEvent(runContext, 'git_finalization', 'info', 'Git finalization completed successfully', {
    branchName,
    commitSha,
    commitStdout: truncateText(commit.stdout, GIT_OUTPUT_MAX_BYTES),
  });
  appendBreadcrumb(pi, {
    runId: runContext.current.runId,
    phase: 'git_finalization',
    level: 'info',
    message: 'Git finalization completed successfully',
    details: { branchName, commitSha },
  });
  return result;
}

async function tryGenerateBranchSlugWithModel(
  pi: PiCloudExtensionAPI,
  ctx: PiCloudExtensionContext,
  runContext: RunContext,
): Promise<string | undefined> {
  const modelPattern = modelCliPattern(ctx.model) ?? runContext.request.model;
  const prompt = truncateText(
    `Generate a concise Git branch slug for this coding task.\n\nRules:\n- Return only lowercase words separated by hyphens.\n- Do not include a prefix like pi/.\n- Do not include quotes, markdown, punctuation, or explanation.\n- Use at most 5 words.\n\nTask:\n${runContext.request.prompt.text}`,
    MODEL_HELPER_PROMPT_MAX_BYTES,
  ).text;
  const result = await runPiPrintHelper(pi, modelPattern, prompt, runContext.repoDir, ctx.signal, runContext.current.deadlineAt).catch(() => undefined);
  if (result === undefined || result.code !== 0) {
    return undefined;
  }

  return sanitizeModelGeneratedSlug(result.stdout);
}

async function generateCommitMessage(
  pi: PiCloudExtensionAPI,
  ctx: PiCloudExtensionContext,
  runContext: RunContext,
  statusPorcelain: string,
): Promise<string> {
  const modelPattern = modelCliPattern(ctx.model) ?? runContext.request.model;
  const diffSummary = await gitStdoutOptional(pi, ['diff', '--stat'], runContext.repoDir, ctx.signal);
  const nameSummary = await gitStdoutOptional(pi, ['diff', '--name-status'], runContext.repoDir, ctx.signal);
  const prompt = truncateText(
    `Generate a concise Git commit subject for this Pi Cloud run.\n\nRules:\n- Return only one line.\n- Use imperative mood when possible.\n- Keep it under 72 characters.\n- Do not include markdown, quotes, or explanation.\n\nUser task:\n${runContext.request.prompt.text}\n\nGit status:\n${statusPorcelain}\n\nDiff stat:\n${diffSummary ?? ''}\n\nChanged files:\n${nameSummary ?? ''}`,
    MODEL_HELPER_PROMPT_MAX_BYTES,
  ).text;
  const modelResult = await runPiPrintHelper(pi, modelPattern, prompt, runContext.repoDir, ctx.signal, runContext.current.deadlineAt).catch(() => undefined);
  const modelSubject = modelResult !== undefined && modelResult.code === 0 ? sanitizeCommitSubject(modelResult.stdout) : undefined;
  return modelSubject ?? deterministicCommitMessage({ runId: runContext.current.runId, promptText: runContext.request.prompt.text });
}

async function runPiPrintHelper(
  pi: PiCloudExtensionAPI,
  modelPattern: string,
  prompt: string,
  cwd: string,
  signal: AbortSignal | undefined,
  deadlineAt: string,
): Promise<ExecResult> {
  const remaining = millisecondsUntil(deadlineAt);
  if (remaining <= 0) {
    throw new Error('run deadline expired before model helper could run');
  }

  const timeout = Math.max(1, Math.min(MODEL_HELPER_TIMEOUT_MS, remaining));
  return pi.exec(
    'pi',
    [
      '--no-session',
      '--no-tools',
      '--no-extensions',
      '--no-context-files',
      '--no-skills',
      '--no-prompt-templates',
      '--no-themes',
      '--approve',
      '--model',
      modelPattern,
      '-p',
      prompt,
    ],
    { cwd, signal, timeout },
  );
}

async function pushBranch(
  pi: PiCloudExtensionAPI,
  branchName: string,
  repoDir: string,
  signal: AbortSignal | undefined,
): Promise<{ readonly exitCode: number; readonly stdout: TruncatedText; readonly stderr: TruncatedText }> {
  const result = await pi.exec('git', ['push', '-u', 'origin', branchName], { cwd: repoDir, signal });
  return {
    exitCode: result.code,
    stdout: truncateText(result.stdout, GIT_OUTPUT_MAX_BYTES),
    stderr: truncateText(result.stderr, GIT_OUTPUT_MAX_BYTES),
  };
}

async function configureGitAuthor(pi: PiCloudExtensionAPI, repoDir: string, signal: AbortSignal | undefined): Promise<void> {
  const authorName = process.env.PI_CLOUD_GIT_AUTHOR_NAME ?? 'pi-cloud[bot]';
  const authorEmail = process.env.PI_CLOUD_GIT_AUTHOR_EMAIL ?? 'pi-cloud@users.noreply.github.com';
  await gitOrThrow(pi, ['config', 'user.name', authorName], repoDir, signal, {
    code: 'git_author_config_failed',
    phase: 'git_finalization',
    message: 'Failed to configure Git author name',
    retryable: false,
  });
  await gitOrThrow(pi, ['config', 'user.email', authorEmail], repoDir, signal, {
    code: 'git_author_config_failed',
    phase: 'git_finalization',
    message: 'Failed to configure Git author email',
    retryable: false,
  });
}

async function headCommitForRun(pi: PiCloudExtensionAPI, runContext: RunContext, signal: AbortSignal | undefined): Promise<string | undefined> {
  const message = await gitStdoutOptional(pi, ['log', '-1', '--format=%B'], runContext.repoDir, signal);
  if (message === undefined || !message.includes(`${FINALIZATION_RUN_TRAILER}: ${runContext.current.runId}`)) {
    return undefined;
  }

  return resolveHeadCommit(pi, runContext.repoDir, signal);
}

async function resolveHeadCommit(pi: PiCloudExtensionAPI, repoDir: string, signal: AbortSignal | undefined): Promise<string> {
  const head = await gitStdoutOrThrow(pi, ['rev-parse', 'HEAD'], repoDir, signal, {
    code: 'git_head_resolution_failed',
    phase: 'git_finalization',
    message: 'Failed to resolve HEAD commit',
    retryable: false,
  });
  return firstLine(head);
}

async function validateGitBranchNameIfPresent(
  pi: PiCloudExtensionAPI,
  branchName: string | undefined,
  repoDir: string,
  signal: AbortSignal | undefined,
): Promise<void> {
  const normalized = normalizeOptionalString(branchName);
  if (normalized === undefined) {
    return;
  }

  if (normalized !== branchName || normalized.startsWith('-')) {
    throw new LifecycleError({
      code: 'git_branch_name_invalid',
      message: `Invalid working branch name: ${normalized}`,
      phase: 'branch_preparation',
      retryable: false,
      details: { branchName: normalized },
    });
  }

  const result = await pi.exec('git', ['check-ref-format', '--branch', normalized], { cwd: repoDir, signal });
  if (result.code !== 0) {
    throw new LifecycleError({
      code: 'git_branch_name_invalid',
      message: `Invalid working branch name: ${normalized}`,
      phase: 'branch_preparation',
      retryable: false,
      details: { branchName: normalized, stdout: truncateText(result.stdout, GIT_OUTPUT_MAX_BYTES), stderr: truncateText(result.stderr, GIT_OUTPUT_MAX_BYTES) },
    });
  }
}

async function currentGitBranch(pi: PiCloudExtensionAPI, repoDir: string, signal: AbortSignal | undefined): Promise<string | undefined> {
  const result = await pi.exec('git', ['branch', '--show-current'], { cwd: repoDir, signal });
  if (result.code !== 0) {
    return undefined;
  }

  return normalizeOptionalString(result.stdout.trim());
}

async function gitRefExists(pi: PiCloudExtensionAPI, ref: string, repoDir: string, signal: AbortSignal | undefined): Promise<boolean> {
  const result = await pi.exec('git', ['show-ref', '--verify', '--quiet', ref], { cwd: repoDir, signal });
  return result.code === 0;
}

async function gitStdoutOptional(
  pi: PiCloudExtensionAPI,
  args: readonly string[],
  repoDir: string,
  signal: AbortSignal | undefined,
): Promise<string | undefined> {
  const result = await pi.exec('git', [...args], { cwd: repoDir, signal });
  return result.code === 0 ? result.stdout : undefined;
}

async function gitStdoutOrThrow(
  pi: PiCloudExtensionAPI,
  args: readonly string[],
  repoDir: string,
  signal: AbortSignal | undefined,
  error: Omit<LifecycleErrorPayload, 'details'>,
): Promise<string> {
  const result = await gitOrThrow(pi, args, repoDir, signal, error);
  return result.stdout;
}

async function gitOrThrow(
  pi: PiCloudExtensionAPI,
  args: readonly string[],
  repoDir: string,
  signal: AbortSignal | undefined,
  error: Omit<LifecycleErrorPayload, 'details'>,
): Promise<ExecResult> {
  const result = await pi.exec('git', [...args], { cwd: repoDir, signal });
  if (result.code !== 0) {
    throw new LifecycleError({
      ...error,
      details: {
        command: ['git', ...args],
        exitCode: result.code,
        killed: result.killed,
        stdout: truncateText(result.stdout, GIT_OUTPUT_MAX_BYTES),
        stderr: truncateText(result.stderr, GIT_OUTPUT_MAX_BYTES),
      },
    });
  }

  return result;
}

async function loadRunContextIfAvailable(): Promise<RunContext | undefined> {
  const controlDir = getControlDir();
  const currentPath = path.join(controlDir, 'current.json');
  const current = await readJsonIfExists<unknown>(currentPath);
  if (current === undefined) {
    return undefined;
  }

  const parsedCurrent = parseCurrentControlFile(current);
  const runDir = path.join(controlDir, 'runs', parsedCurrent.runId);
  const request = await readJsonIfExists<unknown>(path.join(runDir, 'request.json'));
  if (request === undefined) {
    throw new LifecycleError({
      code: 'control_request_missing',
      message: 'Pi Cloud request.json is missing for the active Run',
      phase: 'branch_preparation',
      retryable: true,
      details: { runId: parsedCurrent.runId },
    });
  }

  const parsedRequest = parseRequestControlFile(request);
  if (parsedRequest.runId !== parsedCurrent.runId || parsedRequest.agentId !== parsedCurrent.agentId) {
    return undefined;
  }

  return {
    controlDir,
    repoDir: parsedCurrent.paths.repo,
    sessionsDir: parsedCurrent.paths.sessions,
    runDir,
    current: parsedCurrent,
    request: parsedRequest,
  };
}

function parseCurrentControlFile(value: unknown): CurrentControlFile {
  const record = requireRecord(value, 'current.json');
  const repo = requireRecord(record.repo, 'current.json.repo');
  const paths = requireRecord(record.paths, 'current.json.paths');
  const branchName = optionalString(record.branchName, 'current.json.branchName');
  const branchIsExplicit = optionalBoolean(record.branchIsExplicit, 'current.json.branchIsExplicit');
  const setupCommand = optionalString(record.setupCommand, 'current.json.setupCommand');
  const protocolVersion = requireNumber(record.protocolVersion, 'current.json.protocolVersion');
  if (protocolVersion !== PROTOCOL_VERSION) {
    throw new LifecycleError({
      code: 'control_protocol_mismatch',
      message: `Unsupported Pi Cloud control protocol version: ${protocolVersion}`,
      phase: 'branch_preparation',
      retryable: false,
      details: { protocolVersion, expected: PROTOCOL_VERSION },
    });
  }

  return {
    protocolVersion,
    agentId: requireString(record.agentId, 'current.json.agentId'),
    runId: requireString(record.runId, 'current.json.runId'),
    coldStart: requireBoolean(record.coldStart, 'current.json.coldStart'),
    deadlineAt: requireString(record.deadlineAt, 'current.json.deadlineAt'),
    repo: {
      url: requireString(repo.url, 'current.json.repo.url'),
      startingRef: requireString(repo.startingRef, 'current.json.repo.startingRef'),
    },
    ...(branchName === undefined ? {} : { branchName }),
    ...(branchIsExplicit === undefined ? {} : { branchIsExplicit }),
    baseCommit: requireString(record.baseCommit, 'current.json.baseCommit'),
    ...(setupCommand === undefined ? {} : { setupCommand }),
    paths: {
      repo: requireString(paths.repo, 'current.json.paths.repo'),
      control: requireString(paths.control, 'current.json.paths.control'),
      sessions: requireString(paths.sessions, 'current.json.paths.sessions'),
    },
  };
}

function parseRequestControlFile(value: unknown): RunRequestControlFile {
  const record = requireRecord(value, 'request.json');
  const prompt = requireRecord(record.prompt, 'request.json.prompt');
  const repo = requireRecord(record.repo, 'request.json.repo');
  const branchName = optionalString(record.branchName, 'request.json.branchName');
  const branchIsExplicit = optionalBoolean(record.branchIsExplicit, 'request.json.branchIsExplicit');
  const protocolVersion = requireNumber(record.protocolVersion, 'request.json.protocolVersion');
  if (protocolVersion !== PROTOCOL_VERSION) {
    throw new LifecycleError({
      code: 'control_protocol_mismatch',
      message: `Unsupported Pi Cloud request protocol version: ${protocolVersion}`,
      phase: 'branch_preparation',
      retryable: false,
      details: { protocolVersion, expected: PROTOCOL_VERSION },
    });
  }

  return {
    protocolVersion,
    agentId: requireString(record.agentId, 'request.json.agentId'),
    runId: requireString(record.runId, 'request.json.runId'),
    prompt: { text: requireString(prompt.text, 'request.json.prompt.text') },
    model: requireString(record.model, 'request.json.model'),
    coldStart: requireBoolean(record.coldStart, 'request.json.coldStart'),
    deadlineAt: requireString(record.deadlineAt, 'request.json.deadlineAt'),
    repo: {
      url: requireString(repo.url, 'request.json.repo.url'),
      startingRef: requireString(repo.startingRef, 'request.json.repo.startingRef'),
    },
    ...(branchName === undefined ? {} : { branchName }),
    ...(branchIsExplicit === undefined ? {} : { branchIsExplicit }),
    baseCommit: requireString(record.baseCommit, 'request.json.baseCommit'),
    createdAt: requireString(record.createdAt, 'request.json.createdAt'),
  };
}

async function appendLifecycleEvent(
  runContext: RunContext,
  phase: LifecyclePhase,
  level: LifecycleLevel,
  message: string,
  details?: unknown,
): Promise<void> {
  const event: LifecycleEventRecord = {
    ts: new Date().toISOString(),
    runId: runContext.current.runId,
    phase,
    level,
    message,
    ...(details === undefined ? {} : { details }),
  };
  await fs.mkdir(runContext.runDir, { recursive: true });
  await fs.appendFile(pathsForRun(runContext).eventsJsonl, `${JSON.stringify(event)}\n`, 'utf8');
}

async function writeLifecycleError(runContext: RunContext, payload: LifecycleErrorPayload): Promise<void> {
  await writeJsonAtomic(pathsForRun(runContext).errorJson, {
    protocolVersion: PROTOCOL_VERSION,
    ts: new Date().toISOString(),
    runId: runContext.current.runId,
    ...payload,
  } satisfies LifecycleErrorFile);
}

async function writeBestEffortLifecycleError(error: unknown, fallbackPhase: LifecyclePhase): Promise<void> {
  const controlDir = getControlDir();
  const runId = await bestEffortActiveRunId(controlDir);
  if (runId === undefined || runId.length === 0) {
    return;
  }

  const runDir = path.join(controlDir, 'runs', runId);
  const payload = lifecycleErrorPayload(error, fallbackPhase);
  await fs.mkdir(runDir, { recursive: true });
  await writeJsonAtomic(path.join(runDir, 'error.json'), {
    protocolVersion: PROTOCOL_VERSION,
    ts: new Date().toISOString(),
    runId,
    ...payload,
  } satisfies LifecycleErrorFile);
  const event: LifecycleEventRecord = {
    ts: new Date().toISOString(),
    runId,
    phase: payload.phase,
    level: 'error',
    message: payload.message,
    details: { code: payload.code, retryable: payload.retryable, details: payload.details },
  };
  await fs.appendFile(path.join(runDir, 'events.jsonl'), `${JSON.stringify(event)}\n`, 'utf8');
}

async function bestEffortActiveRunId(controlDir: string): Promise<string | undefined> {
  const current = await readJsonIfExists<unknown>(path.join(controlDir, 'current.json')).catch(() => undefined);
  if (current !== undefined && current !== null && typeof current === 'object' && !Array.isArray(current)) {
    const runId = (current as Record<string, unknown>).runId;
    if (typeof runId === 'string' && runId.length > 0) {
      return runId;
    }
  }

  return process.env.PI_CLOUD_RUN_ID;
}

function setupSkippedResult(runId: string, startedAtDate: Date, reason: string): SetupResultFile {
  const finishedAtDate = new Date();
  return {
    protocolVersion: PROTOCOL_VERSION,
    runId,
    skipped: true,
    reason,
    startedAt: startedAtDate.toISOString(),
    finishedAt: finishedAtDate.toISOString(),
    durationMs: finishedAtDate.getTime() - startedAtDate.getTime(),
  };
}

function piCloudAgentInstruction(runId: string): string {
  return [
    `Pi Cloud lifecycle instructions for Run ${runId}:`,
    '- Make the requested code changes in the working tree only.',
    '- Do not run git commit, git push, git tag, gh pr, or any other command that publishes changes.',
    '- Do not create commits manually. Pi Cloud will stage changes, create at most one commit, and push the working branch after you finish.',
    '- If there are no code changes to make, explain that clearly; Pi Cloud will record a successful no-change result.',
  ].join('\n');
}

function pathsForRun(runContext: RunContext): {
  readonly eventsJsonl: string;
  readonly branchJson: string;
  readonly setupJson: string;
  readonly finalizationJson: string;
  readonly errorJson: string;
  readonly stopJson: string;
} {
  return {
    eventsJsonl: path.join(runContext.runDir, 'events.jsonl'),
    branchJson: path.join(runContext.runDir, 'branch.json'),
    setupJson: path.join(runContext.runDir, 'setup.json'),
    finalizationJson: path.join(runContext.runDir, 'finalization.json'),
    errorJson: path.join(runContext.runDir, 'error.json'),
    stopJson: path.join(runContext.runDir, 'stop.json'),
  };
}

async function readStopSignal(runContext: RunContext): Promise<StopSignalFile | undefined> {
  const stopSignal = await readJsonIfExists<StopSignalFile>(pathsForRun(runContext).stopJson);
  if (stopSignal === undefined) {
    return undefined;
  }

  if (stopSignal.runId !== undefined && stopSignal.runId !== runContext.current.runId) {
    return undefined;
  }

  return stopSignal;
}

async function writeJsonAtomic(filePath: string, value: unknown): Promise<void> {
  const directory = path.dirname(filePath);
  await fs.mkdir(directory, { recursive: true });
  const temporaryPath = path.join(directory, `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${crypto.randomUUID()}.tmp`);
  let removeTemporary = true;
  let handle: FileHandle | undefined;

  try {
    handle = await fs.open(temporaryPath, 'wx', 0o644);
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, 'utf8');
    await handle.sync();
    await handle.close();
    handle = undefined;
    await fs.chmod(temporaryPath, 0o644).catch(() => undefined);
    await fs.rename(temporaryPath, filePath);
    await fs.chmod(filePath, 0o644).catch(() => undefined);
    removeTemporary = false;
    await fsyncDirectory(directory);
  } finally {
    if (handle !== undefined) {
      await handle.close().catch(() => undefined);
    }
    if (removeTemporary) {
      await fs.rm(temporaryPath, { force: true }).catch(() => undefined);
    }
  }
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

async function readTailAsTruncatedText(filePath: string, maxBytes: number): Promise<TruncatedText> {
  let handle: FileHandle | undefined;
  try {
    handle = await fs.open(filePath, 'r');
    const stat = await handle.stat();
    const bytesToRead = Math.min(stat.size, maxBytes);
    const start = Math.max(0, stat.size - bytesToRead);
    const buffer = Buffer.alloc(bytesToRead);
    await handle.read(buffer, 0, bytesToRead, start);
    const text = redactSecrets(buffer.toString('utf8'));
    return {
      text: stat.size > maxBytes ? `[truncated to last ${maxBytes} bytes]\n${text}` : text,
      truncated: stat.size > maxBytes,
      bytes: stat.size,
      maxBytes,
    };
  } catch (error) {
    if (isNodeErrorWithCode(error, 'ENOENT')) {
      return { text: '', truncated: false, bytes: 0, maxBytes };
    }
    throw error;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function fsyncDirectory(directory: string): Promise<void> {
  let handle: FileHandle | undefined;
  try {
    handle = await fs.open(directory, 'r');
    await handle.sync();
  } catch {
    // Best effort only. Some filesystems do not support directory fsync.
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

class LifecycleError extends Error {
  readonly payload: LifecycleErrorPayload;

  constructor(payload: LifecycleErrorPayload) {
    super(payload.message);
    this.name = 'LifecycleError';
    this.payload = payload;
  }
}

function lifecycleErrorPayload(error: unknown, fallbackPhase: LifecyclePhase): LifecycleErrorPayload {
  if (error instanceof LifecycleError) {
    return error.payload;
  }

  if (error instanceof Error) {
    return {
      code: fallbackPhase === 'setup' ? 'setup_failed' : fallbackPhase === 'git_finalization' ? 'git_finalization_failed' : 'git_branch_prepare_failed',
      message: error.message,
      phase: fallbackPhase,
      retryable: false,
      details: { name: error.name },
    };
  }

  return {
    code: fallbackPhase === 'setup' ? 'setup_failed' : fallbackPhase === 'git_finalization' ? 'git_finalization_failed' : 'git_branch_prepare_failed',
    message: String(error),
    phase: fallbackPhase,
    retryable: false,
  };
}

function requireRecord(value: unknown, field: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new LifecycleError({
      code: 'control_file_invalid',
      message: `${field} must be an object`,
      phase: 'branch_preparation',
      retryable: false,
      details: { field },
    });
  }

  return value as Record<string, unknown>;
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new LifecycleError({
      code: 'control_file_invalid',
      message: `${field} must be a non-empty string`,
      phase: 'branch_preparation',
      retryable: false,
      details: { field },
    });
  }

  return value;
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }

  if (typeof value !== 'string') {
    throw new LifecycleError({
      code: 'control_file_invalid',
      message: `${field} must be a string when present`,
      phase: 'branch_preparation',
      retryable: false,
      details: { field },
    });
  }

  return value;
}

function optionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }

  if (typeof value !== 'boolean') {
    throw new LifecycleError({
      code: 'control_file_invalid',
      message: `${field} must be a boolean when present`,
      phase: 'branch_preparation',
      retryable: false,
      details: { field },
    });
  }

  return value;
}

function requireNumber(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new LifecycleError({
      code: 'control_file_invalid',
      message: `${field} must be a number`,
      phase: 'branch_preparation',
      retryable: false,
      details: { field },
    });
  }

  return value;
}

function requireBoolean(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') {
    throw new LifecycleError({
      code: 'control_file_invalid',
      message: `${field} must be a boolean`,
      phase: 'branch_preparation',
      retryable: false,
      details: { field },
    });
  }

  return value;
}

function normalizeOptionalString(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }

  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

function normalizeTextWords(value: string): string[] {
  return value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .match(/[a-z0-9]+/g) ?? [];
}

function stripMarkdownFences(value: string): string {
  return value.replace(/^```(?:[a-zA-Z0-9_-]+)?\s*/, '').replace(/```\s*$/g, '').trim();
}

function truncateCommitSubject(value: string): string {
  const singleLine = value.replace(/\s+/g, ' ').trim();
  if (singleLine.length <= 72) {
    return singleLine;
  }

  return singleLine.slice(0, 69).replace(/\s+\S*$/, '').replace(/[ .,:;-]+$/g, '') || singleLine.slice(0, 69);
}

function capitalizeWord(value: string): string {
  const first = value.charAt(0);
  return `${first.toUpperCase()}${value.slice(1)}`;
}

function firstLine(value: string): string {
  return value.split('\n').find((line) => line.trim().length > 0)?.trim() ?? '';
}

function modelCliPattern(model: PiCloudModelInfo | undefined): string | undefined {
  if (model?.provider !== undefined && model.provider.length > 0 && model.id !== undefined && model.id.length > 0) {
    return `${model.provider}/${model.id}`;
  }

  if (model?.id !== undefined && model.id.length > 0) {
    return model.id;
  }

  return undefined;
}

function millisecondsUntil(deadlineAt: string): number {
  const deadline = Date.parse(deadlineAt);
  if (!Number.isFinite(deadline)) {
    return 0;
  }

  return deadline - Date.now();
}

function getControlDir(): string {
  return process.env.PI_CLOUD_CONTROL_DIR ?? DEFAULT_CONTROL_DIR;
}

function appendBreadcrumb(
  pi: PiCloudExtensionAPI,
  event: {
    readonly runId?: string;
    readonly phase: LifecyclePhase;
    readonly level: LifecycleLevel;
    readonly message: string;
    readonly details?: unknown;
  },
): void {
  try {
    pi.appendEntry('pi-cloud', {
      ts: new Date().toISOString(),
      protocolVersion: PROTOCOL_VERSION,
      extensionVersion: EXTENSION_VERSION,
      ...event,
    });
  } catch {
    // Breadcrumbs are useful session metadata but must never break lifecycle execution.
  }
}

function redactSecrets(value: string): string {
  let redacted = value;
  for (const secret of secretValuesFromEnvironment()) {
    redacted = redacted.replaceAll(secret, '[REDACTED]');
  }

  return redacted;
}

function secretValuesFromEnvironment(): readonly string[] {
  return Object.entries(process.env)
    .filter(([name, value]) => value !== undefined && value.length >= 4 && /TOKEN|KEY|SECRET|PASSWORD/i.test(name))
    .map(([, value]) => value)
    .filter((value): value is string => value !== undefined);
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

function isNodeErrorWithCode(error: unknown, code: string): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === code;
}
