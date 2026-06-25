import type { Request, Response, Router } from 'express';
import express from 'express';

import type { AppConfig } from '../../config/index.js';
import type { RunOrchestrator } from '../../orchestration/index.js';
import { deleteAgentDataDirectory } from '../../persistence/index.js';
import type { AgentRecord, InitializedPersistence, RunRecord, TerminalRunStatus } from '../../persistence/index.js';
import {
  resolveWorkerResourceLimits,
  WorkerResourceLimitValidationError,
  type DockerWorkerManager,
} from '../../workers/index.js';
import { HttpApiError, validationError } from '../errors.js';
import { mapAgentResponse, mapPublicRunResult, mapRunResponse, mapRunSummaryResponse } from '../mappers.js';
import {
  resolveAgentModel,
  validateCreateAgentRequest,
  validateCreateRunRequest,
} from '../validation.js';

const MIB_BYTES = 1024 * 1024;

export interface AgentRoutesDependencies {
  readonly config: AppConfig;
  readonly persistence: InitializedPersistence;
  readonly orchestrator: RunOrchestrator;
  readonly workerManager?: DockerWorkerManager;
}

export function createAgentRouter({ config, persistence, orchestrator, workerManager }: AgentRoutesDependencies): Router {
  const router = express.Router();
  const repositories = persistence.repositories;

  router.post('/agents', (req: Request, res: Response) => {
    const validated = validateCreateAgentRequest(req.body);
    const model = resolveAgentModel(validated.model, config.defaultModel);
    const workerImage = validated.workerImage ?? config.workerImage;
    const resourceLimits = resolveResourceLimitsForApi(validated.resourceLimits);

    let agent: AgentRecord | undefined;
    try {
      agent = repositories.agents.create({
        name: validated.name,
        repoUrl: validated.repoUrl,
        startingRef: validated.startingRef,
        branchName: validated.branchName,
        branchIsExplicit: validated.branchName !== undefined,
        model,
        setupCommand: validated.setupCommand,
        workerImage,
        resourceLimits,
      });

      if (Object.keys(validated.envVars).length > 0) {
        repositories.envVars.createMany(agent.id, validated.envVars);
      }

      const run = repositories.runs.create({ agentId: agent.id, promptText: validated.promptText });
      orchestrator.startRun(run.id);

      res.status(201).json({
        agent: mapAgent(agent),
        run: mapRunResponse(run, { agent }),
      });
    } catch (error) {
      if (agent !== undefined) {
        repositories.agents.delete(agent.id);
        void deleteAgentDataDirectory(config.dataDir, agent.id).catch((deleteError: unknown) => {
          req.log.warn({ err: deleteError, agentId: agent?.id }, 'failed to clean up Agent data directory after create failure');
        });
      }

      throw error;
    }
  });

  router.get('/agents', (_req: Request, res: Response) => {
    const agents = repositories.agents.list().map((agentRecord) => mapAgent(agentRecord));
    res.status(200).json(agents);
  });

  router.get('/agents/:agentId', (req: Request, res: Response) => {
    const agent = getAgentOrThrow(requiredParam(req, 'agentId'));
    res.status(200).json(mapAgent(agent));
  });

  router.delete('/agents/:agentId', async (req: Request, res: Response) => {
    const agentId = requiredParam(req, 'agentId');
    getAgentOrThrow(agentId);

    try {
      await Promise.resolve(orchestrator.discardAgentRuns(agentId));
    } catch (error) {
      req.log.warn({ err: error, agentId, operation: 'discard_agent_runs' }, 'failed to discard Agent runs during Agent deletion');
    }

    if (workerManager !== undefined) {
      try {
        await workerManager.removeWorkerForAgent(agentId);
      } catch (error) {
        req.log.warn({ err: error, agentId, operation: 'remove_worker_for_agent' }, 'failed to remove Agent worker during Agent deletion');
      }
    }

    repositories.envVars.deleteForAgent(agentId);
    const deleted = repositories.agents.delete(agentId);
    if (!deleted) {
      throw notFound('agent_not_found', 'Agent not found');
    }

    try {
      await deleteAgentDataDirectory(config.dataDir, agentId);
    } catch (error) {
      req.log.warn({ err: error, agentId }, 'failed to delete Agent data directory');
    }

    res.status(204).send();
  });

  router.post('/agents/:agentId/runs', (req: Request, res: Response) => {
    const agent = getAgentOrThrow(requiredParam(req, 'agentId'));
    const validated = validateCreateRunRequest(req.body);
    const activeRun = repositories.runs.getActiveForAgent(agent.id);

    if (activeRun !== undefined) {
      throw new HttpApiError(409, {
        code: 'agent_busy',
        message: 'Agent already has an active run',
        phase: 'agent',
        retryable: true,
      });
    }

    try {
      const run = repositories.runs.create({ agentId: agent.id, promptText: validated.promptText });
      orchestrator.startRun(run.id);
      res.status(201).json({ run: mapRunResponse(run, { agent }) });
    } catch (error) {
      if (isSqliteConstraintError(error)) {
        throw new HttpApiError(409, {
          code: 'agent_busy',
          message: 'Agent already has an active run',
          phase: 'agent',
          retryable: true,
        });
      }

      throw error;
    }
  });

  router.get('/agents/:agentId/runs', (req: Request, res: Response) => {
    const agent = getAgentOrThrow(requiredParam(req, 'agentId'));
    const runs = repositories.runs.listForAgent(agent.id).map((run) => mapRunSummaryResponse(run, { agent }));
    res.status(200).json(runs);
  });

  router.get('/agents/:agentId/runs/:runId', (req: Request, res: Response) => {
    const { agent, run } = getAgentRunOrThrow(requiredParam(req, 'agentId'), requiredParam(req, 'runId'));
    res.status(200).json(mapRunResponse(run, { agent }));
  });

  router.get('/agents/:agentId/runs/:runId/stream', (req: Request, res: Response) => {
    const { agent, run } = getAgentRunOrThrow(requiredParam(req, 'agentId'), requiredParam(req, 'runId'));
    const afterSequence = parseLastEventId(req.get('last-event-id'), run.id);
    validateLastEventIdForRun(run.id, afterSequence);

    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    let lastSequence = afterSequence;
    let closed = false;
    let sawDone = hasDoneAtOrBefore(run.id, afterSequence);

    const interval = setInterval(flushEvents, 50);
    const heartbeat = setInterval(() => {
      if (!closed) {
        writeSseEvent(res, undefined, 'heartbeat', { ts: new Date().toISOString() });
      }
    }, 15_000);

    const closeStream = (): void => {
      if (closed) {
        return;
      }

      closed = true;
      clearInterval(interval);
      clearInterval(heartbeat);
      res.end();
    };

    function flushEvents(): void {
      const events = repositories.runEvents.listForRun(run.id, lastSequence);
      for (const event of events) {
        lastSequence = event.sequence;
        writeSseEvent(res, `${run.id}:${event.sequence}`, event.eventName, mapSseEventData(event.eventName, event.data));
        if (event.eventName === 'done') {
          sawDone = true;
        }
      }

      if (sawDone) {
        closeStream();
        return;
      }

      const latestRun = repositories.runs.getById(run.id);
      if (latestRun !== undefined && isTerminalRun(latestRun) && events.length === 0) {
        writeSseEvent(res, undefined, 'done', terminalDoneData(latestRun));
        sawDone = true;
        closeStream();
      }
    }

    function mapSseEventData(eventName: string, data: unknown): unknown {
      if (eventName !== 'result') {
        return data;
      }

      const latestRun = repositories.runs.getById(run.id);
      return latestRun === undefined ? mapPublicRunResult(data, { agent }) : mapPublicRunResult(latestRun, { agent });
    }

    req.on('close', closeStream);
    flushEvents();
  });

  router.post('/agents/:agentId/runs/:runId/cancel', (req: Request, res: Response) => {
    const { agent, run } = getAgentRunOrThrow(requiredParam(req, 'agentId'), requiredParam(req, 'runId'));
    const cancelResult = orchestrator.cancelRun(run.id);

    if (cancelResult.kind === 'not_found') {
      throw notFound('run_not_found', 'Run not found');
    }

    if (cancelResult.kind === 'not_cancellable') {
      const payload = cancelResult.reason === 'git_finalization'
        ? {
            code: 'run_not_cancellable',
            message: 'Run cannot be cancelled after finalization has started',
            phase: 'git_finalization',
            retryable: false,
          }
        : {
            code: 'run_not_cancellable',
            message: 'Run is not cancellable',
            retryable: false,
          };

      throw new HttpApiError(409, payload);
    }

    res.status(202).json({ run: mapRunResponse(cancelResult.run, { agent }) });
  });

  return router;

  function mapAgent(agent: AgentRecord): Record<string, unknown> {
    const [latestRun] = repositories.runs.listForAgent(agent.id);
    return mapAgentResponse(agent, {
      envVars: repositories.envVars.listForAgent(agent.id),
      latestRun,
      workerContainer: repositories.workerContainers.getForAgent(agent.id),
    });
  }

  function getAgentOrThrow(agentId: string): AgentRecord {
    const agent = repositories.agents.getById(agentId);
    if (agent === undefined) {
      throw notFound('agent_not_found', 'Agent not found');
    }

    return agent;
  }

  function getAgentRunOrThrow(agentId: string, runId: string): { readonly agent: AgentRecord; readonly run: RunRecord } {
    const agent = getAgentOrThrow(agentId);
    const run = repositories.runs.getById(runId);

    if (run === undefined || run.agentId !== agent.id) {
      throw notFound('run_not_found', 'Run not found');
    }

    return { agent, run };
  }

  function resolveResourceLimitsForApi(resourceLimits: Record<string, unknown>): Record<string, unknown> {
    try {
      return resolveWorkerResourceLimits(resourceLimits, config);
    } catch (error) {
      if (error instanceof WorkerResourceLimitValidationError) {
        throw validationError('invalid_resource_limits', publicResourceLimitValidationMessage(error, config));
      }

      throw error;
    }
  }

  function validateLastEventIdForRun(runId: string, afterSequence: number): void {
    if (afterSequence === 0) {
      return;
    }

    const exists = repositories.runEvents.listForRun(runId, afterSequence - 1).some((event) => event.sequence === afterSequence);
    if (!exists) {
      throw invalidLastEventIdError('Last-Event-ID does not identify an event for this Run');
    }
  }

  function hasDoneAtOrBefore(runId: string, sequence: number): boolean {
    return sequence > 0 && repositories.runEvents.listForRun(runId).some((event) => event.eventName === 'done' && event.sequence <= sequence);
  }
}

function requiredParam(req: Request, name: string): string {
  const value = req.params[name];
  if (typeof value !== 'string' || value.length === 0) {
    throw validationError('validation_error', `Missing path parameter: ${name}`);
  }

  return value;
}

function notFound(code: string, message: string): HttpApiError {
  return new HttpApiError(404, {
    code,
    message,
    retryable: false,
  });
}

function isSqliteConstraintError(error: unknown): boolean {
  return error instanceof Error && /constraint|unique|runs_one_active_per_agent/i.test(error.message);
}

function publicResourceLimitValidationMessage(error: WorkerResourceLimitValidationError, config: AppConfig): string {
  if (error.field !== 'resourceLimits.memoryBytes') {
    return error.message;
  }

  const maxMemoryMiB = config.workerMaximums.memoryBytes / MIB_BYTES;
  const publicMaximum = Number.isSafeInteger(maxMemoryMiB) ? `${maxMemoryMiB} MiB` : `${config.workerMaximums.memoryBytes} bytes`;

  return error.message
    .replaceAll('resourceLimits.memoryBytes', 'resourceLimits.memoryMiB')
    .replace(`configured maximum ${config.workerMaximums.memoryBytes}`, `configured maximum ${publicMaximum}`);
}

function invalidLastEventIdError(message: string): HttpApiError {
  return new HttpApiError(400, {
    code: 'invalid_last_event_id',
    message,
    phase: 'stream',
    retryable: false,
  });
}

function parseLastEventId(value: string | undefined, runId: string): number {
  if (value === undefined || value.trim().length === 0) {
    return 0;
  }

  const trimmed = value.trim();
  const parsedSequence = trimmed.includes(':') ? parseRunScopedLastEventId(trimmed, runId) : parseSequenceId(trimmed);
  if (!Number.isSafeInteger(parsedSequence)) {
    throw invalidLastEventIdError('Last-Event-ID must be a safe integer sequence ID');
  }

  return parsedSequence;
}

function parseRunScopedLastEventId(value: string, runId: string): number {
  const separator = value.lastIndexOf(':');
  const eventRunId = value.slice(0, separator);
  const sequence = value.slice(separator + 1);
  if (eventRunId !== runId) {
    throw invalidLastEventIdError('Last-Event-ID belongs to a different Run');
  }

  return parseSequenceId(sequence);
}

function parseSequenceId(value: string): number {
  if (!/^\d+$/.test(value)) {
    throw invalidLastEventIdError('Last-Event-ID must be a non-negative integer sequence ID');
  }

  return Number.parseInt(value, 10);
}

function writeSseEvent(res: Response, id: string | number | undefined, eventName: string, data: unknown): void {
  if (id !== undefined) {
    res.write(`id: ${id}\n`);
  }
  res.write(`event: ${eventName}\n`);
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

function isTerminalRun(run: RunRecord): run is RunRecord & { readonly status: TerminalRunStatus } {
  return run.status === 'FINISHED' || run.status === 'ERROR' || run.status === 'CANCELLED';
}

function terminalDoneData(run: RunRecord & { readonly status: TerminalRunStatus }): { readonly runId: string; readonly status: TerminalRunStatus } {
  return { runId: run.id, status: run.status };
}
