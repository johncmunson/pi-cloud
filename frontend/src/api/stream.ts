import { ApiClientError, normalizeApiError } from './client';
import type { components } from './openapi';

export type RunStreamEventName = components['schemas']['StreamEventName'] | (string & {});
export type RunStreamEventData =
  | components['schemas']['StatusEventData']
  | components['schemas']['TextDeltaEventData']
  | components['schemas']['ToolCallEventData']
  | components['schemas']['RunResult']
  | components['schemas']['ApiError']
  | components['schemas']['DoneEventData']
  | components['schemas']['HeartbeatEventData']
  | unknown;

export interface ParsedSseEvent {
  readonly id?: string;
  readonly event: string;
  readonly data: string;
}

export interface RunStreamEvent {
  readonly id?: string;
  readonly event: RunStreamEventName;
  readonly data: RunStreamEventData;
  readonly rawData: string;
}

export interface RunStreamCloseResult {
  readonly reason: 'done' | 'aborted';
  readonly lastEventId?: string;
}

export interface StreamRunEventsOptions {
  readonly agentId: string;
  readonly runId: string;
  readonly token: string;
  readonly baseUrl?: string;
  readonly fetch?: typeof fetch;
  readonly signal?: AbortSignal;
  readonly initialLastEventId?: string;
  readonly reconnect?: boolean;
  readonly retryDelayMs?: number;
  readonly onEvent: (event: RunStreamEvent) => void;
  readonly onHeartbeat?: (event: RunStreamEvent) => void;
  readonly onRetryDelay?: (retryDelayMs: number) => void;
  readonly onReconnect?: (lastEventId: string | undefined) => void;
  readonly onError?: (error: unknown) => void;
}

export interface SseParserOptions {
  readonly onEvent: (event: ParsedSseEvent) => void;
  readonly onRetry?: (retryDelayMs: number) => void;
}

const DEFAULT_RETRY_DELAY_MS = 1_000;

export class SseParser {
  private readonly decoder = new TextDecoder();
  private buffer = '';
  private eventName = '';
  private eventId: string | undefined;
  private dataLines: string[] = [];

  constructor(private readonly options: SseParserOptions) {}

  feed(chunk: Uint8Array | string): void {
    this.buffer += typeof chunk === 'string' ? chunk : this.decoder.decode(chunk, { stream: true });
    this.processBufferedLines();
  }

  close(): void {
    const remainingDecoded = this.decoder.decode();
    if (remainingDecoded.length > 0) {
      this.buffer += remainingDecoded;
    }

    if (this.buffer.length > 0) {
      const trailingLine = this.buffer;
      this.buffer = '';
      this.processLine(trailingLine);
    }

    this.dispatchEvent();
  }

  private processBufferedLines(): void {
    while (this.buffer.length > 0) {
      const lineEnd = firstLineEndingIndex(this.buffer);
      if (lineEnd === -1) {
        return;
      }

      const line = this.buffer.slice(0, lineEnd);
      const skip = this.buffer[lineEnd] === '\r' && this.buffer[lineEnd + 1] === '\n' ? 2 : 1;
      this.buffer = this.buffer.slice(lineEnd + skip);
      this.processLine(line);
    }
  }

  private processLine(line: string): void {
    if (line.length === 0) {
      this.dispatchEvent();
      return;
    }

    if (line.startsWith(':')) {
      return;
    }

    const separatorIndex = line.indexOf(':');
    const field = separatorIndex === -1 ? line : line.slice(0, separatorIndex);
    const rawValue = separatorIndex === -1 ? '' : line.slice(separatorIndex + 1);
    const value = rawValue.startsWith(' ') ? rawValue.slice(1) : rawValue;

    switch (field) {
      case 'data':
        this.dataLines.push(value);
        break;
      case 'event':
        this.eventName = value;
        break;
      case 'id':
        if (!value.includes('\0')) {
          this.eventId = value;
        }
        break;
      case 'retry': {
        if (/^\d+$/.test(value)) {
          this.options.onRetry?.(Number.parseInt(value, 10));
        }
        break;
      }
    }
  }

  private dispatchEvent(): void {
    if (this.dataLines.length === 0) {
      this.eventName = '';
      return;
    }

    const event: ParsedSseEvent = {
      event: this.eventName.length === 0 ? 'message' : this.eventName,
      data: this.dataLines.join('\n'),
      ...(this.eventId === undefined ? {} : { id: this.eventId }),
    };

    this.options.onEvent(event);
    this.eventName = '';
    this.dataLines = [];
  }
}

export function createSseParser(options: SseParserOptions): SseParser {
  return new SseParser(options);
}

export async function streamRunEvents(options: StreamRunEventsOptions): Promise<RunStreamCloseResult> {
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  const reconnect = options.reconnect ?? true;
  const seenEventIds = new Set<string>();
  let lastEventId = cleanLastEventId(options.initialLastEventId);
  let retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;

  while (true) {
    if (options.signal?.aborted) {
      return { reason: 'aborted', ...(lastEventId === undefined ? {} : { lastEventId }) };
    }

    const attemptController = new AbortController();
    const abortAttempt = () => attemptController.abort();
    options.signal?.addEventListener('abort', abortAttempt, { once: true });
    let sawDone = false;

    try {
      const response = await fetchImpl(streamUrl(options.baseUrl, options.agentId, options.runId), {
        method: 'GET',
        headers: streamHeaders(options.token, lastEventId),
        signal: attemptController.signal,
      });

      if (!response.ok) {
        throw new ApiClientError(normalizeApiError(await parseErrorBody(response), response.status));
      }

      if (response.body === null) {
        throw new Error('Run stream response did not include a readable body.');
      }

      const reader = response.body.getReader();
      const parser = createSseParser({
        onRetry: (nextRetryDelayMs) => {
          retryDelayMs = nextRetryDelayMs;
          options.onRetryDelay?.(nextRetryDelayMs);
        },
        onEvent: (parsedEvent) => {
          const event = toRunStreamEvent(parsedEvent);

          if (event.event === 'heartbeat') {
            options.onHeartbeat?.(event);
            return;
          }

          if (event.id !== undefined) {
            if (seenEventIds.has(event.id)) {
              return;
            }

            seenEventIds.add(event.id);
            if (event.id.length > 0) {
              lastEventId = event.id;
            }
          }

          options.onEvent(event);
          if (event.event === 'done') {
            sawDone = true;
          }
        },
      });

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            break;
          }

          parser.feed(value);
          if (sawDone) {
            await reader.cancel();
            break;
          }
        }
      } finally {
        parser.close();
        reader.releaseLock();
      }

      if (sawDone) {
        attemptController.abort();
        return { reason: 'done', ...(lastEventId === undefined ? {} : { lastEventId }) };
      }

      if (!reconnect) {
        throw new Error('Run stream ended before a done event was received.');
      }
    } catch (error) {
      if (options.signal?.aborted || attemptController.signal.aborted) {
        return { reason: 'aborted', ...(lastEventId === undefined ? {} : { lastEventId }) };
      }

      options.onError?.(error);
      if (!reconnect || error instanceof ApiClientError) {
        throw error;
      }
    } finally {
      options.signal?.removeEventListener('abort', abortAttempt);
    }

    options.onReconnect?.(lastEventId);
    try {
      await abortableDelay(retryDelayMs, options.signal);
    } catch (error) {
      if (options.signal?.aborted) {
        return { reason: 'aborted', ...(lastEventId === undefined ? {} : { lastEventId }) };
      }

      throw error;
    }
  }
}

function firstLineEndingIndex(input: string): number {
  const newlineIndex = input.indexOf('\n');
  const carriageReturnIndex = input.indexOf('\r');

  if (newlineIndex === -1) {
    return carriageReturnIndex;
  }

  if (carriageReturnIndex === -1) {
    return newlineIndex;
  }

  return Math.min(newlineIndex, carriageReturnIndex);
}

function streamHeaders(token: string, lastEventId: string | undefined): Headers {
  const headers = new Headers({ Accept: 'text/event-stream' });
  headers.set('Authorization', `Bearer ${token}`);
  if (lastEventId !== undefined && lastEventId.length > 0) {
    headers.set('Last-Event-ID', lastEventId);
  }

  return headers;
}

function streamUrl(baseUrl: string | undefined, agentId: string, runId: string): string {
  const path = `/v1/agents/${encodeURIComponent(agentId)}/runs/${encodeURIComponent(runId)}/stream`;
  return baseUrl === undefined || baseUrl.length === 0 ? path : new URL(path, baseUrl).toString();
}

function toRunStreamEvent(event: ParsedSseEvent): RunStreamEvent {
  return {
    ...event,
    event: event.event,
    rawData: event.data,
    data: parseEventData(event.data),
  };
}

function parseEventData(data: string): unknown {
  if (data.trim().length === 0) {
    return null;
  }

  try {
    return JSON.parse(data) as unknown;
  } catch {
    return data;
  }
}

async function parseErrorBody(response: Response): Promise<unknown> {
  const text = await response.text();
  if (text.trim().length === 0) {
    return undefined;
  }

  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function cleanLastEventId(lastEventId: string | undefined): string | undefined {
  if (lastEventId === undefined) {
    return undefined;
  }

  const trimmed = lastEventId.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

function abortableDelay(delayMs: number, signal: AbortSignal | undefined): Promise<void> {
  if (delayMs <= 0) {
    return signal?.aborted ? Promise.reject(new DOMException('Aborted', 'AbortError')) : Promise.resolve();
  }

  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }

    const timeout = globalThis.setTimeout(resolve, delayMs);
    signal?.addEventListener(
      'abort',
      () => {
        globalThis.clearTimeout(timeout);
        reject(new DOMException('Aborted', 'AbortError'));
      },
      { once: true },
    );
  });
}
