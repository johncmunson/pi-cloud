import type { Logger } from 'pino';

import type { PersistenceRepositories, RunEventRecord, StreamEventName } from '../persistence/index.js';

export type PublicStreamEventName = StreamEventName;

export interface PublicStreamEvent {
  readonly eventName: PublicStreamEventName;
  readonly data: unknown;
}

export interface EventSink {
  append(runId: string, eventName: PublicStreamEventName, data: unknown): RunEventRecord | undefined;
  appendStatus(runId: string, data: StatusEventData): RunEventRecord | undefined;
  appendError(runId: string, data: ErrorEventData): RunEventRecord | undefined;
  appendTerminalEvents(runId: string, result: TerminalResultEventData, done?: DoneEventData): void;
  hasEvent(runId: string, eventName: PublicStreamEventName): boolean;
  list(runId: string, afterSequence?: number): readonly RunEventRecord[];
}

export interface StatusEventData {
  readonly status: string;
  readonly phase?: string;
  readonly message?: string;
  readonly level?: string;
  readonly timestamp?: string;
}

export interface ErrorEventData {
  readonly code: string;
  readonly message: string;
  readonly phase?: string;
  readonly retryable?: boolean;
}

export interface TerminalResultEventData {
  readonly status: string;
  readonly statusReason?: string;
  readonly [key: string]: unknown;
}

export interface DoneEventData {
  readonly status: string;
  readonly [key: string]: unknown;
}

export interface CreateSqliteEventSinkOptions {
  readonly repositories: PersistenceRepositories;
  readonly logger?: Logger;
}

export interface PiEventMapperOptions {
  readonly exposeThinkingEvents: boolean;
  readonly redact?: (value: string) => string;
}

export interface EventSinkBoundary {
  readonly module: 'event-sink';
}

export function createEventSinkBoundary(): EventSinkBoundary {
  return { module: 'event-sink' };
}

export function createSqliteEventSink(options: CreateSqliteEventSinkOptions): EventSink {
  return new SqliteEventSink(options.repositories, options.logger);
}

export function mapPiRpcEventToPublicEvents(
  event: Record<string, unknown>,
  options: PiEventMapperOptions,
): readonly PublicStreamEvent[] {
  const type = stringField(event, 'type')?.toLowerCase();
  const redact = options.redact ?? ((value: string) => value);

  if (isAssistantDeltaType(type)) {
    const text = firstStringField(event, ['text', 'delta', 'content', 'message']);
    if (text === undefined || text.length === 0) {
      return [];
    }

    return [{ eventName: 'assistant', data: { text: redact(text) } }];
  }

  if (isThinkingDeltaType(type)) {
    if (!options.exposeThinkingEvents) {
      return [];
    }

    const text = firstStringField(event, ['text', 'delta', 'content', 'message', 'thinking']);
    if (text === undefined || text.length === 0) {
      return [];
    }

    return [{ eventName: 'thinking', data: { text: redact(text) } }];
  }

  if (isToolEvent(event, type)) {
    return [{ eventName: 'tool_call', data: mapToolEvent(event, type, redact) }];
  }

  return [];
}

class SqliteEventSink implements EventSink {
  constructor(
    private readonly repositories: PersistenceRepositories,
    private readonly logger: Logger | undefined,
  ) {}

  append(runId: string, eventName: PublicStreamEventName, data: unknown): RunEventRecord | undefined {
    try {
      return this.repositories.runEvents.append({ runId, eventName, data });
    } catch (error) {
      this.logger?.warn({ err: error, runId, eventName }, 'failed to append Run stream event');
      return undefined;
    }
  }

  appendStatus(runId: string, data: StatusEventData): RunEventRecord | undefined {
    return this.append(runId, 'status', compactObject({ ...data }));
  }

  appendError(runId: string, data: ErrorEventData): RunEventRecord | undefined {
    return this.append(runId, 'error', compactObject({ ...data }));
  }

  appendTerminalEvents(runId: string, result: TerminalResultEventData, done: DoneEventData = { status: result.status }): void {
    const existing = this.repositories.runEvents.listForRun(runId);
    if (!existing.some((event) => event.eventName === 'result')) {
      this.append(runId, 'result', compactObject(result));
    }

    if (!existing.some((event) => event.eventName === 'done')) {
      this.append(runId, 'done', compactObject(done));
    }
  }

  hasEvent(runId: string, eventName: PublicStreamEventName): boolean {
    return this.repositories.runEvents.listForRun(runId).some((event) => event.eventName === eventName);
  }

  list(runId: string, afterSequence = 0): readonly RunEventRecord[] {
    return this.repositories.runEvents.listForRun(runId, afterSequence);
  }
}

function isAssistantDeltaType(type: string | undefined): boolean {
  return type === 'text_delta' || type === 'assistant_delta' || type === 'assistant_text_delta' || type === 'message_delta';
}

function isThinkingDeltaType(type: string | undefined): boolean {
  return type === 'thinking_delta' || type === 'reasoning_delta' || type === 'thought_delta';
}

function isToolEvent(event: Record<string, unknown>, type: string | undefined): boolean {
  if (type !== undefined && (type.includes('tool') || type.includes('function_call'))) {
    return true;
  }

  return (
    typeof event.toolName === 'string' ||
    typeof event.tool_name === 'string' ||
    typeof event.tool === 'string' ||
    typeof event.toolCallId === 'string' ||
    typeof event.tool_call_id === 'string'
  );
}

function mapToolEvent(event: Record<string, unknown>, type: string | undefined, redact: (value: string) => string): Record<string, unknown> {
  return compactObject({
    type: type ?? stringField(event, 'event'),
    toolCallId: firstStringField(event, ['toolCallId', 'tool_call_id', 'callId', 'id']),
    name: firstStringField(event, ['toolName', 'tool_name', 'name', 'tool']),
    status: firstStringField(event, ['status', 'state', 'phase']) ?? type,
    message: redact(firstStringField(event, ['message', 'summary']) ?? ''),
  });
}

function firstStringField(record: Record<string, unknown>, names: readonly string[]): string | undefined {
  for (const name of names) {
    const value = stringField(record, name);
    if (value !== undefined) {
      return value;
    }
  }

  return undefined;
}

function stringField(record: Record<string, unknown>, name: string): string | undefined {
  const value = record[name];
  return typeof value === 'string' ? value : undefined;
}

function compactObject<T extends Record<string, unknown>>(input: T): Record<string, unknown> {
  return Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined && value !== ''));
}
