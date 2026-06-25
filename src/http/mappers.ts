import type {
  AgentRecord,
  EnvVarReadModel,
  RunRecord,
  WorkerContainerRecord,
} from '../persistence/index.js';

const MIB_BYTES = 1024 * 1024;

export interface AgentResponseOptions {
  readonly envVars: readonly EnvVarReadModel[];
  readonly latestRun?: RunRecord;
  readonly workerContainer?: WorkerContainerRecord;
}

export interface RunResponseOptions {
  readonly agent?: AgentRecord;
}

export interface RunSummaryResponseOptions {
  readonly agent?: AgentRecord;
}

export function mapAgentResponse(agent: AgentRecord, options: AgentResponseOptions): Record<string, unknown> {
  const envVarNames = options.envVars.map((envVar) => envVar.name);

  return {
    id: agent.id,
    name: agent.name ?? null,
    createdAt: agent.createdAt,
    updatedAt: agent.updatedAt,
    repo: mapRepoMetadata(agent),
    model: agent.model,
    branch: mapAgentBranchMetadata(agent),
    envVarNames,
    runtime: mapRuntimeConfig(agent),
    worker: mapWorkerState(options.workerContainer, agent.resourceLimits),
    latestRun: options.latestRun === undefined ? null : mapRunSummaryResponse(options.latestRun, { agent }),
  };
}

export function mapRunResponse(run: RunRecord, options: RunResponseOptions = {}): Record<string, unknown> {
  return compactObject({
    id: run.id,
    agentId: run.agentId,
    status: run.status,
    prompt: { text: run.promptText },
    branch: mapPublicBranchMetadata(firstRecord([run.branchMetadata, run.result, run.finalization]), options.agent),
    result: mapPublicRunResult(run, options),
    error: mapPublicApiError(run.error) ?? mapPublicApiErrorFromResult(run.result) ?? null,
    sessionPath: options.agent?.activeSessionPath ?? null,
    startedAt: run.startedAt ?? null,
    finishedAt: run.finishedAt ?? null,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
  });
}

export function mapRunSummaryResponse(run: RunRecord, options: RunSummaryResponseOptions = {}): Record<string, unknown> {
  return {
    id: run.id,
    agentId: run.agentId,
    status: run.status,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    startedAt: run.startedAt ?? null,
    finishedAt: run.finishedAt ?? null,
    promptPreview: promptPreview(run.promptText),
    branch: mapPublicBranchMetadata(firstRecord([run.branchMetadata, run.result, run.finalization]), options.agent),
    result: mapPublicRunResult(run, options),
    error: mapPublicApiError(run.error) ?? mapPublicApiErrorFromResult(run.result) ?? null,
  };
}

export function mapPublicRunResult(runOrResult: RunRecord | unknown, options: RunResponseOptions = {}): Record<string, unknown> | null {
  const run = isRunRecordLike(runOrResult) ? runOrResult : undefined;
  const resultInput = run === undefined ? runOrResult : run.result;
  const result = recordOrUndefined(resultInput);

  if (result === undefined && run === undefined) {
    return null;
  }

  if (result === undefined) {
    if (run?.status === 'FINISHED' || run?.status === 'ERROR' || run?.status === 'CANCELLED') {
      return compactObject({
        status: run.status,
        error: mapPublicApiError(run.error) ?? errorFromStatusReason(run.statusReason) ?? null,
      });
    }

    return null;
  }

  const status = stringValue(result.status) ?? run?.status;
  if (status === undefined) {
    return null;
  }

  const finalization = recordOrUndefined(run?.finalization);
  const branch = mapPublicBranchMetadata(firstRecord([result.branch, result, run?.branchMetadata, finalization]), options.agent);
  const commit = mapPublicCommitMetadata([result.commit, result, finalization]);
  const push = mapPublicPushMetadata([result.push, result, finalization], branch);
  const error = mapPublicApiError(result.error) ?? mapPublicApiError(run?.error) ?? errorFromStatusReason(stringValue(result.statusReason) ?? run?.statusReason);
  const finalAssistantText = stringValue(result.finalAssistantText) ?? run?.finalAssistantText;

  return compactObject({
    status,
    noChanges: booleanValue(result.noChanges) ?? booleanValue(finalization?.noChanges),
    branch,
    commit,
    push,
    finalAssistantText,
    error,
    gitUncertainty: gitUncertaintyText(result, finalization),
  });
}

function mapRepoMetadata(agent: AgentRecord): Record<string, unknown> {
  return {
    url: agent.repoUrl,
    startingRef: agent.startingRef ?? null,
    resolvedStartingRef: agent.resolvedStartingRef ?? null,
    baseCommit: agent.baseCommit ?? null,
  };
}

function mapAgentBranchMetadata(agent: AgentRecord): Record<string, unknown> | null {
  if (agent.branchName === undefined && agent.baseCommit === undefined) {
    return null;
  }

  return compactObject({
    name: agent.branchName,
    explicit: agent.branchIsExplicit,
    baseCommit: agent.baseCommit ?? null,
    startingRef: agent.startingRef ?? null,
    resolvedStartingRef: agent.resolvedStartingRef ?? null,
  });
}

function mapPublicBranchMetadata(input: unknown, agent: AgentRecord | undefined): Record<string, unknown> | null {
  const record = recordOrUndefined(input);
  const name = firstStringFromRecords([record, agentRecord(agent)], ['name', 'branchName']);
  const explicit = firstBooleanFromRecords([record, agentRecord(agent)], ['explicit', 'isExplicit', 'branchIsExplicit']);
  const baseCommit = firstStringFromRecords([record, agentRecord(agent)], ['baseCommit']);
  const startingRef = firstStringFromRecords([record, agentRecord(agent)], ['startingRef']);
  const resolvedStartingRef = firstStringFromRecords([record, agentRecord(agent)], ['resolvedStartingRef']);
  const remoteExists = firstBooleanFromRecords([record], ['remoteExists', 'remoteBranchExistedBeforeCheckout']);
  const createdAt = firstStringFromRecords([record], ['createdAt', 'checkedOutAt']);

  if (
    name === undefined &&
    baseCommit === undefined &&
    startingRef === undefined &&
    resolvedStartingRef === undefined &&
    remoteExists === undefined &&
    createdAt === undefined
  ) {
    return null;
  }

  return compactObject({
    name,
    explicit,
    baseCommit: baseCommit ?? null,
    startingRef: startingRef ?? null,
    resolvedStartingRef: resolvedStartingRef ?? null,
    remoteExists,
    createdAt,
  });
}

function mapPublicCommitMetadata(inputs: readonly unknown[]): Record<string, unknown> | null {
  const records = inputs.map(recordOrUndefined);
  const sha = firstStringFromRecords(records, ['sha', 'commitSha']);
  if (sha === undefined) {
    return null;
  }

  return compactObject({
    sha,
    message: firstStringFromRecords(records, ['message', 'commitMessage']) ?? null,
  });
}

function mapPublicPushMetadata(inputs: readonly unknown[], branch: Record<string, unknown> | null): Record<string, unknown> | null {
  const records = inputs.map(recordOrUndefined);
  const rawRemote = firstStringFromRecords(records, ['remote']);
  const rawBranch = firstStringFromRecords(records, ['branch']);
  const split = splitRemoteBranch(rawRemote);
  const remote = split?.remote ?? rawRemote;
  const branchName = rawBranch ?? split?.branch ?? stringValue(branch?.name);
  const pushedAt = firstStringFromRecords(records, ['pushedAt', 'finishedAt']);
  const url = firstStringFromRecords(records, ['url']);
  const pushed = firstBooleanFromRecords(records, ['pushed']);

  if (pushed !== true && rawRemote === undefined && rawBranch === undefined && pushedAt === undefined && url === undefined) {
    return null;
  }

  return compactObject({
    remote,
    branch: branchName,
    pushedAt,
    url: url ?? null,
  });
}

function mapPublicApiError(input: unknown): Record<string, unknown> | undefined {
  const record = recordOrUndefined(input);
  if (record === undefined) {
    return undefined;
  }

  const code = stringValue(record.code);
  const message = stringValue(record.message);
  if (code === undefined || message === undefined) {
    return undefined;
  }

  return compactObject({
    code,
    message,
    phase: normalizeApiErrorPhase(stringValue(record.phase)) ?? null,
    retryable: booleanValue(record.retryable) ?? null,
  });
}

function normalizeApiErrorPhase(phase: string | undefined): string | undefined {
  return phase === 'control_plane' ? 'restart' : phase;
}

function mapPublicApiErrorFromResult(input: unknown): Record<string, unknown> | undefined {
  const result = recordOrUndefined(input);
  return result === undefined ? undefined : mapPublicApiError(result.error) ?? errorFromStatusReason(stringValue(result.statusReason));
}

function errorFromStatusReason(statusReason: string | undefined): Record<string, unknown> | undefined {
  if (statusReason === undefined) {
    return undefined;
  }

  return {
    code: statusReason,
    message: messageForStatusReason(statusReason),
    phase: null,
    retryable: null,
  };
}

function messageForStatusReason(statusReason: string): string {
  switch (statusReason) {
    case 'user_cancelled':
      return 'Run was cancelled';
    case 'run_timeout':
      return 'Run timed out';
    case 'control_plane_restarted':
      return 'Run was active when the control plane restarted';
    default:
      return 'Run failed';
  }
}

function gitUncertaintyText(result: Record<string, unknown>, finalization: Record<string, unknown> | undefined): string | undefined {
  const explicit = firstStringFromRecords([result, finalization], ['gitUncertainty']);
  if (explicit !== undefined) {
    return explicit;
  }

  if (firstBooleanFromRecords([result, finalization], ['gitStateUncertain']) === true) {
    return 'Git state may be uncertain because the Run timed out during finalization';
  }

  return undefined;
}

function mapRuntimeConfig(agent: AgentRecord): Record<string, unknown> {
  return {
    setupCommand: agent.setupCommand ?? null,
    workerImage: agent.workerImage ?? null,
    resourceLimits: mapResourceLimits(agent.resourceLimits),
  };
}

function mapResourceLimits(resourceLimits: Record<string, unknown>): Record<string, unknown> {
  return compactObject({
    cpus: numberValue(resourceLimits.cpus),
    memoryMiB: memoryMiBValue(resourceLimits),
    pids: integerValue(resourceLimits.pids),
    runTimeoutSeconds: integerValue(resourceLimits.runTimeoutSeconds),
    containerIdleTtlSeconds: integerValue(resourceLimits.containerIdleTtlSeconds),
  });
}

function mapWorkerState(container: WorkerContainerRecord | undefined, resourceLimits: Record<string, unknown>): Record<string, unknown> {
  if (container === undefined) {
    return {
      state: 'none',
      containerId: null,
      image: null,
      idleExpiresAt: null,
      coldStart: null,
    };
  }

  const state = mapWorkerStateName(container.state);

  return {
    state,
    containerId: container.dockerContainerId,
    image: container.image,
    idleExpiresAt: state === 'hot' ? idleExpiresAt(container.idleSince, resourceLimits) : null,
    coldStart: null,
  };
}

function mapWorkerStateName(state: string): string {
  switch (state) {
    case 'creating':
      return 'starting';
    case 'running':
    case 'idle':
      return 'hot';
    case 'none':
    case 'starting':
    case 'hot':
    case 'cold':
    case 'removing':
    case 'removed':
    case 'error':
      return state;
    default:
      return 'error';
  }
}

function idleExpiresAt(idleSince: string | undefined, resourceLimits: Record<string, unknown>): string | null {
  if (idleSince === undefined) {
    return null;
  }

  const ttlSeconds = numberValue(resourceLimits.containerIdleTtlSeconds);
  if (ttlSeconds === undefined) {
    return null;
  }

  const idleSinceMs = Date.parse(idleSince);
  if (!Number.isFinite(idleSinceMs)) {
    return null;
  }

  return new Date(idleSinceMs + ttlSeconds * 1000).toISOString();
}

function numberValue(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function integerValue(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined;
}

function memoryMiBValue(resourceLimits: Record<string, unknown>): number | undefined {
  const existingMemoryMiB = integerValue(resourceLimits.memoryMiB);
  if (existingMemoryMiB !== undefined) {
    return existingMemoryMiB;
  }

  const memoryBytes = numberValue(resourceLimits.memoryBytes);
  if (memoryBytes === undefined) {
    return undefined;
  }

  const memoryMiB = memoryBytes / MIB_BYTES;
  return Number.isSafeInteger(memoryMiB) ? memoryMiB : undefined;
}

function promptPreview(promptText: string): string {
  const maxLength = 160;
  if (promptText.length <= maxLength) {
    return promptText;
  }

  return `${promptText.slice(0, maxLength - 1)}…`;
}

function compactObject(input: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined));
}

function recordOrUndefined(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function firstRecord(values: readonly unknown[]): Record<string, unknown> | undefined {
  for (const value of values) {
    const record = recordOrUndefined(value);
    if (record !== undefined) {
      return record;
    }
  }

  return undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function booleanValue(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function firstStringFromRecords(records: readonly (Record<string, unknown> | undefined)[], keys: readonly string[]): string | undefined {
  for (const record of records) {
    if (record === undefined) {
      continue;
    }

    for (const key of keys) {
      const value = stringValue(record[key]);
      if (value !== undefined) {
        return value;
      }
    }
  }

  return undefined;
}

function firstBooleanFromRecords(records: readonly (Record<string, unknown> | undefined)[], keys: readonly string[]): boolean | undefined {
  for (const record of records) {
    if (record === undefined) {
      continue;
    }

    for (const key of keys) {
      const value = booleanValue(record[key]);
      if (value !== undefined) {
        return value;
      }
    }
  }

  return undefined;
}

function agentRecord(agent: AgentRecord | undefined): Record<string, unknown> | undefined {
  if (agent === undefined) {
    return undefined;
  }

  return {
    name: agent.branchName,
    branchName: agent.branchName,
    explicit: agent.branchIsExplicit,
    branchIsExplicit: agent.branchIsExplicit,
    baseCommit: agent.baseCommit,
    startingRef: agent.startingRef,
    resolvedStartingRef: agent.resolvedStartingRef,
  };
}

function splitRemoteBranch(remote: string | undefined): { readonly remote: string; readonly branch: string } | undefined {
  if (remote === undefined) {
    return undefined;
  }

  const separator = remote.indexOf('/');
  if (separator <= 0 || separator === remote.length - 1) {
    return undefined;
  }

  return { remote: remote.slice(0, separator), branch: remote.slice(separator + 1) };
}

function isRunRecordLike(value: unknown): value is RunRecord {
  const record = recordOrUndefined(value);
  return typeof record?.id === 'string' && typeof record.agentId === 'string' && typeof record.status === 'string' && 'promptText' in record;
}
