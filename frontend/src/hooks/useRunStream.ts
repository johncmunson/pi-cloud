import { useEffect, useState } from 'react';
import { isApiClientError, normalizeApiError, type NormalizedApiError, type Run } from '../api/client';
import { streamRunEvents, type RunStreamEvent } from '../api/stream';
import type { components } from '../api/openapi';

export interface RunStreamState {
  readonly isStreaming: boolean;
  readonly status: Run['status'] | null;
  readonly statusEvents: readonly components['schemas']['StatusEventData'][];
  readonly assistantText: readonly string[];
  readonly thinkingText: readonly string[];
  readonly toolCalls: readonly Record<string, unknown>[];
  readonly result: Run['result'] | null;
  readonly error: Run['error'] | null;
  readonly done: components['schemas']['DoneEventData'] | null;
  readonly lastEventId: string | null;
  readonly connectionError: NormalizedApiError | null;
}

export interface UseRunStreamOptions {
  readonly agentId: string;
  readonly runId: string;
  readonly token: string | null;
  readonly enabled: boolean;
  readonly fetch?: typeof fetch;
  readonly onComplete?: () => void | Promise<void>;
}

export interface RunStreamSubscriptionOptions extends UseRunStreamOptions {
  readonly onState: (updater: (state: RunStreamState) => RunStreamState) => void;
}

export const INITIAL_RUN_STREAM_STATE: RunStreamState = {
  isStreaming: false,
  status: null,
  statusEvents: [],
  assistantText: [],
  thinkingText: [],
  toolCalls: [],
  result: null,
  error: null,
  done: null,
  lastEventId: null,
  connectionError: null,
};

export function useRunStream({ agentId, runId, token, enabled, fetch: fetchImpl, onComplete }: UseRunStreamOptions): RunStreamState {
  const [state, setState] = useState<RunStreamState>(INITIAL_RUN_STREAM_STATE);

  useEffect(() => {
    setState(INITIAL_RUN_STREAM_STATE);
  }, [agentId, runId]);

  useEffect(() => {
    if (!enabled || token === null || agentId.length === 0 || runId.length === 0) {
      return undefined;
    }

    return startRunStreamSubscription({ agentId, runId, token, enabled, fetch: fetchImpl, onComplete, onState: setState });
  }, [agentId, enabled, fetchImpl, onComplete, runId, token]);

  return state;
}

export function startRunStreamSubscription(options: RunStreamSubscriptionOptions): () => void {
  const controller = new AbortController();
  let active = true;

  options.onState((state) => ({ ...state, isStreaming: true, connectionError: null }));

  void streamRunEvents({
    agentId: options.agentId,
    runId: options.runId,
    token: options.token ?? '',
    fetch: options.fetch,
    signal: controller.signal,
    onEvent: (event) => {
      if (!active) {
        return;
      }

      options.onState((state) => applyRunStreamEvent(state, event));
    },
    onError: (error) => {
      if (!active) {
        return;
      }

      options.onState((state) => ({ ...state, connectionError: toNormalizedStreamError(error) }));
    },
  })
    .then((result) => {
      if (!active) {
        return;
      }

      options.onState((state) => ({
        ...state,
        isStreaming: false,
        lastEventId: result.lastEventId ?? state.lastEventId,
      }));

      if (result.reason === 'done') {
        void options.onComplete?.();
      }
    })
    .catch((error: unknown) => {
      if (!active) {
        return;
      }

      options.onState((state) => ({
        ...state,
        isStreaming: false,
        connectionError: toNormalizedStreamError(error),
      }));
    });

  return () => {
    active = false;
    controller.abort();
  };
}

export function applyRunStreamEvent(state: RunStreamState, event: RunStreamEvent): RunStreamState {
  const lastEventId = event.id ?? state.lastEventId;

  switch (event.event) {
    case 'status': {
      const data = asRecord(event.data);
      const status = runStatus(data?.status) ?? state.status;
      const statusEvent = statusEventData(event.data);
      return {
        ...state,
        status,
        lastEventId,
        statusEvents: statusEvent === null ? state.statusEvents : [...state.statusEvents, statusEvent],
      };
    }
    case 'assistant': {
      const text = textDelta(event.data);
      return {
        ...state,
        lastEventId,
        assistantText: text === null ? state.assistantText : [...state.assistantText, text],
      };
    }
    case 'thinking': {
      const text = textDelta(event.data);
      return {
        ...state,
        lastEventId,
        thinkingText: text === null ? state.thinkingText : [...state.thinkingText, text],
      };
    }
    case 'tool_call': {
      const toolCall = asRecord(event.data);
      return {
        ...state,
        lastEventId,
        toolCalls: toolCall === undefined ? state.toolCalls : [...state.toolCalls, toolCall],
      };
    }
    case 'result': {
      const result = resultData(event.data);
      const status = runStatus(asRecord(result)?.status) ?? state.status;
      return { ...state, lastEventId, result, status };
    }
    case 'error': {
      return { ...state, lastEventId, error: errorData(event.data), status: 'ERROR' };
    }
    case 'done': {
      const done = doneData(event.data);
      return { ...state, done, status: done?.status ?? state.status, lastEventId };
    }
    default:
      return { ...state, lastEventId };
  }
}

function statusEventData(data: unknown): components['schemas']['StatusEventData'] | null {
  const record = asRecord(data);
  const status = runStatus(record?.status);
  if (record === undefined || status === null) {
    return null;
  }

  const statusEvent: components['schemas']['StatusEventData'] = { status };
  if (typeof record.phase === 'string' || record.phase === null) {
    statusEvent.phase = record.phase as components['schemas']['StatusEventData']['phase'];
  }
  if (typeof record.message === 'string' || record.message === null) {
    statusEvent.message = record.message;
  }

  return statusEvent;
}

function textDelta(data: unknown): string | null {
  const record = asRecord(data);
  const text = record?.text;
  return typeof text === 'string' && text.length > 0 ? text : null;
}

function resultData(data: unknown): Run['result'] | null {
  const record = asRecord(data);
  return record === undefined ? null : (record as Run['result']);
}

function errorData(data: unknown): Run['error'] | null {
  const record = asRecord(data);
  return record === undefined ? null : (record as Run['error']);
}

function doneData(data: unknown): components['schemas']['DoneEventData'] | null {
  const record = asRecord(data);
  const status = runStatus(record?.status);
  const runId = record?.runId;
  if (status === null || typeof runId !== 'string') {
    return null;
  }

  return { runId, status };
}

function runStatus(value: unknown): Run['status'] | null {
  return value === 'CREATING' || value === 'RUNNING' || value === 'FINISHED' || value === 'ERROR' || value === 'CANCELLED' ? value : null;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function toNormalizedStreamError(error: unknown): NormalizedApiError {
  return isApiClientError(error) ? error.normalized : normalizeApiError(error);
}
