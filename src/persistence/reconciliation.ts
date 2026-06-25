import type { PersistenceRepositories, RunRecord, RunRepository } from './repositories.js';

export const CONTROL_PLANE_RESTARTED_REASON = 'control_plane_restarted';

export interface StartupReconciliationResult {
  readonly runsMarkedErrored: number;
}

interface RestartErrorPayload {
  readonly code: typeof CONTROL_PLANE_RESTARTED_REASON;
  readonly message: string;
  readonly phase: 'control_plane';
  readonly retryable: boolean;
}

export function reconcileRunsAfterControlPlaneRestart(input: PersistenceRepositories | RunRepository): StartupReconciliationResult {
  const repositories = isPersistenceRepositories(input) ? input : undefined;
  const runs: RunRepository = repositories === undefined ? (input as RunRepository) : repositories.runs;
  const activeRuns = runs.listActive();

  for (const run of activeRuns) {
    const error = controlPlaneRestartedError();
    const result = controlPlaneRestartedResult(error);
    runs.updateStatus(run.id, {
      status: 'ERROR',
      statusReason: CONTROL_PLANE_RESTARTED_REASON,
      error,
      result,
      finishedAt: new Date().toISOString(),
    });

    if (repositories !== undefined) {
      appendRestartEvents(repositories, run, error, result);
    }
  }

  return { runsMarkedErrored: activeRuns.length };
}

function appendRestartEvents(
  repositories: PersistenceRepositories,
  run: RunRecord,
  error: RestartErrorPayload,
  result: Record<string, unknown>,
): void {
  const existingEvents = repositories.runEvents.listForRun(run.id);
  if (!existingEvents.some((event) => event.eventName === 'error')) {
    repositories.runEvents.append({ runId: run.id, eventName: 'error', data: error });
  }
  if (!existingEvents.some((event) => event.eventName === 'result')) {
    repositories.runEvents.append({ runId: run.id, eventName: 'result', data: result });
  }
  if (!existingEvents.some((event) => event.eventName === 'done')) {
    repositories.runEvents.append({ runId: run.id, eventName: 'done', data: { runId: run.id, status: 'ERROR' } });
  }
}

function controlPlaneRestartedError(): RestartErrorPayload {
  return {
    code: CONTROL_PLANE_RESTARTED_REASON,
    message: 'Run was active when the control plane restarted',
    phase: 'control_plane',
    retryable: true,
  };
}

function controlPlaneRestartedResult(error: RestartErrorPayload): Record<string, unknown> {
  return {
    status: 'ERROR',
    statusReason: CONTROL_PLANE_RESTARTED_REASON,
    error,
  };
}

function isPersistenceRepositories(input: PersistenceRepositories | RunRepository): input is PersistenceRepositories {
  return 'runs' in input && 'runEvents' in input;
}
