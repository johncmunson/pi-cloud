import type {
  AgentRecord,
  EnvVarReadModel,
  RunRecord,
  WorkerContainerRecord,
} from '../persistence/index.js';

export interface AgentResponseOptions {
  readonly envVars: readonly EnvVarReadModel[];
  readonly latestRun?: RunRecord;
  readonly workerContainer?: WorkerContainerRecord;
}

export interface RunResponseOptions {
  readonly includePrompt: boolean;
}

export function mapAgentResponse(agent: AgentRecord, options: AgentResponseOptions): Record<string, unknown> {
  const envVarNames = options.envVars.map((envVar) => envVar.name);

  return compactObject({
    id: agent.id,
    name: agent.name,
    repo: compactObject({
      url: agent.repoUrl,
      startingRef: agent.startingRef,
      resolvedStartingRef: agent.resolvedStartingRef,
    }),
    branch: compactObject({
      name: agent.branchName,
      isExplicit: agent.branchIsExplicit,
      baseCommit: agent.baseCommit,
    }),
    model: agent.model,
    setupCommand: agent.setupCommand,
    workerImage: agent.workerImage,
    resourceLimits: agent.resourceLimits,
    activeSessionPath: agent.activeSessionPath,
    envVars: envVarNames,
    envVarNames,
    worker: mapWorkerResponse(options.workerContainer),
    latestRun: options.latestRun === undefined ? undefined : mapRunResponse(options.latestRun, { includePrompt: false }),
    createdAt: agent.createdAt,
    updatedAt: agent.updatedAt,
  });
}

export function mapRunResponse(run: RunRecord, options: RunResponseOptions): Record<string, unknown> {
  return compactObject({
    id: run.id,
    agentId: run.agentId,
    status: run.status,
    statusReason: run.statusReason,
    prompt: options.includePrompt ? { text: run.promptText } : undefined,
    error: run.error,
    result: run.result,
    finalAssistantText: run.finalAssistantText,
    branchMetadata: run.branchMetadata,
    finalization: run.finalization,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
  });
}

function mapWorkerResponse(container: WorkerContainerRecord | undefined): Record<string, unknown> {
  if (container === undefined) {
    return { hot: false };
  }

  return compactObject({
    hot: container.state === 'running' || container.state === 'idle',
    dockerContainerId: container.dockerContainerId,
    image: container.image,
    state: container.state,
    lastSeenAt: container.lastSeenAt,
    idleSince: container.idleSince,
  });
}

function compactObject(input: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined));
}
