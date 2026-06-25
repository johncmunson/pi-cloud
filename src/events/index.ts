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
  readonly runId: string;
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

export const PUBLIC_STATUS_PHASES = [
  'validation',
  'agent',
  'worker_startup',
  'cloning',
  'setup',
  'starting_pi',
  'branch_preparation',
  'agent_execution',
  'git_finalization',
  'cleanup',
  'stream',
  'timeout',
  'cancellation',
  'restart',
  'rpc',
  'lifecycle',
  'git',
  'worker',
  'queued',
  'hot_resume',
  'idle_retention',
  'completed',
  'cancelled',
  'stub_execution',
  'error_cleanup',
  'lifecycle_error_cleanup',
  'timeout_cleanup',
  'stopped_cleanup',
  'hot_resume_unhealthy',
  'git_finalization_timeout_grace',
  'git_finalization_timeout_kill',
  'git_clone',
  'git_checkout',
  'session',
  'control_plane',
] as const;

const PUBLIC_STATUS_PHASE_SET = new Set<string>(PUBLIC_STATUS_PHASES);

type PublicToolStatus = 'started' | 'running' | 'completed' | 'failed';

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

  const nestedAssistantEvent = recordField(event, 'assistantMessageEvent');
  if (nestedAssistantEvent !== undefined) {
    return mapAssistantMessageEvent(nestedAssistantEvent, event, options.exposeThinkingEvents, redact);
  }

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
    return this.append(runId, 'status', compactObject({ ...data, phase: normalizePublicStatusPhase(data.phase) }));
  }

  appendError(runId: string, data: ErrorEventData): RunEventRecord | undefined {
    return this.append(runId, 'error', compactObject({ ...data, phase: normalizePublicStatusPhase(data.phase) }));
  }

  appendTerminalEvents(runId: string, result: TerminalResultEventData, done: DoneEventData = { runId, status: result.status }): void {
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

function mapAssistantMessageEvent(
  assistantEvent: Record<string, unknown>,
  envelope: Record<string, unknown>,
  exposeThinkingEvents: boolean,
  redact: (value: string) => string,
): readonly PublicStreamEvent[] {
  const type = stringField(assistantEvent, 'type')?.toLowerCase();

  if (isAssistantDeltaType(type)) {
    const text = firstStringField(assistantEvent, ['text', 'delta', 'content', 'message']);
    return text === undefined || text.length === 0 ? [] : [{ eventName: 'assistant', data: { text: redact(text) } }];
  }

  if (isThinkingDeltaType(type)) {
    if (!exposeThinkingEvents) {
      return [];
    }

    const text = firstStringField(assistantEvent, ['text', 'delta', 'content', 'message', 'thinking']);
    return text === undefined || text.length === 0 ? [] : [{ eventName: 'thinking', data: { text: redact(text) } }];
  }

  if (isAssistantToolCallEvent(type) || isToolEvent(assistantEvent, type)) {
    return [{ eventName: 'tool_call', data: mapAssistantToolCallEvent(assistantEvent, envelope, type, redact) }];
  }

  return [];
}

function isAssistantToolCallEvent(type: string | undefined): boolean {
  return type === 'toolcall_start' || type === 'toolcall_delta' || type === 'toolcall_end' || type === 'toolcall_error';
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
  return compactDefinedObject({
    id: firstStringField(event, ['toolCallId', 'tool_call_id', 'callId', 'id']),
    name: firstStringField(event, ['toolName', 'tool_name', 'name', 'tool', 'functionName', 'function_name']),
    status: normalizeToolStatusFromEvent(event, type),
    input: redactUnknown(firstPresentField(event, ['input', 'toolInput', 'tool_input', 'arguments', 'args', 'parameters']), redact),
    output: redactUnknown(firstPresentField(event, ['output', 'toolOutput', 'tool_output', 'partialResult', 'partial_result', 'result']), redact),
  });
}

function mapAssistantToolCallEvent(
  assistantEvent: Record<string, unknown>,
  envelope: Record<string, unknown>,
  type: string | undefined,
  redact: (value: string) => string,
): Record<string, unknown> {
  const toolCall = toolCallFromAssistantEvent(assistantEvent) ?? toolCallFromAssistantEnvelope(envelope, assistantEvent);
  const input =
    firstPresentField(assistantEvent, ['input', 'toolInput', 'tool_input', 'arguments', 'args', 'parameters']) ??
    firstPresentField(toolCall ?? {}, ['arguments', 'args', 'input', 'parameters']) ??
    (type === 'toolcall_delta' ? stringField(assistantEvent, 'delta') : undefined);

  return compactDefinedObject({
    id: firstStringField(assistantEvent, ['toolCallId', 'tool_call_id', 'callId', 'id']) ?? firstStringField(toolCall ?? {}, ['id', 'toolCallId', 'tool_call_id']),
    name:
      firstStringField(assistantEvent, ['toolName', 'tool_name', 'name', 'tool', 'functionName', 'function_name']) ??
      firstStringField(toolCall ?? {}, ['name', 'toolName', 'tool_name', 'functionName', 'function_name']),
    status: normalizeToolStatusFromEvent(assistantEvent, type),
    input: redactUnknown(input, redact),
    output: redactUnknown(firstPresentField(assistantEvent, ['output', 'toolOutput', 'tool_output', 'partialResult', 'partial_result', 'result']), redact),
  });
}

export function normalizePublicStatusPhase(phase: string | undefined): string | undefined {
  if (phase === undefined) {
    return undefined;
  }

  return PUBLIC_STATUS_PHASE_SET.has(phase) ? phase : 'lifecycle';
}

function normalizeToolStatusFromEvent(event: Record<string, unknown>, type: string | undefined): PublicToolStatus | undefined {
  if (event.isError === true || event.error === true) {
    return 'failed';
  }

  return normalizeToolStatus(firstStringField(event, ['status', 'state', 'phase']), type, stringField(event, 'event'));
}

function normalizeToolStatus(...statuses: readonly (string | undefined)[]): PublicToolStatus | undefined {
  for (const status of statuses) {
    const normalized = normalizeSingleToolStatus(status);
    if (normalized !== undefined) {
      return normalized;
    }
  }

  return undefined;
}

function normalizeSingleToolStatus(status: string | undefined): PublicToolStatus | undefined {
  if (status === undefined) {
    return undefined;
  }

  switch (status.toLowerCase().replaceAll('-', '_')) {
    case 'tool_start':
    case 'tool_started':
    case 'tool_call_start':
    case 'tool_call_started':
    case 'toolcall_start':
    case 'tool_execution_start':
    case 'function_call_start':
    case 'start':
    case 'started':
      return 'started';

    case 'tool_delta':
    case 'tool_running':
    case 'tool_call_delta':
    case 'toolcall_delta':
    case 'tool_execution_update':
    case 'function_call_delta':
    case 'running':
    case 'in_progress':
      return 'running';

    case 'tool_end':
    case 'tool_done':
    case 'tool_result':
    case 'tool_call_end':
    case 'toolcall_end':
    case 'tool_execution_end':
    case 'function_call_result':
    case 'completed':
    case 'complete':
    case 'success':
    case 'succeeded':
      return 'completed';

    case 'tool_error':
    case 'tool_failed':
    case 'tool_call_error':
    case 'toolcall_error':
    case 'tool_execution_error':
    case 'function_call_error':
    case 'failed':
    case 'failure':
    case 'error':
      return 'failed';

    default:
      return undefined;
  }
}

function toolCallFromAssistantEvent(event: Record<string, unknown>): Record<string, unknown> | undefined {
  return recordField(event, 'toolCall') ?? recordField(event, 'tool_call') ?? recordField(event, 'functionCall') ?? recordField(event, 'function_call');
}

function toolCallFromAssistantEnvelope(
  envelope: Record<string, unknown>,
  assistantEvent: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const partial = recordField(assistantEvent, 'partial') ?? recordField(envelope, 'message');
  const content = partial?.content;
  if (!Array.isArray(content)) {
    return undefined;
  }

  const contentIndex = numberField(assistantEvent, 'contentIndex');
  const candidate = contentIndex === undefined ? content.find(isToolCallRecord) : content[contentIndex];
  return isToolCallRecord(candidate) ? candidate : undefined;
}

function isToolCallRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }

  const record = value as Record<string, unknown>;
  return record.type === 'toolCall' || typeof record.id === 'string' || typeof record.name === 'string' || typeof record.arguments === 'object';
}

function firstPresentField(record: Record<string, unknown>, names: readonly string[]): unknown {
  for (const name of names) {
    if (Object.hasOwn(record, name) && record[name] !== undefined) {
      return record[name];
    }
  }

  return undefined;
}

function redactUnknown(value: unknown, redact: (value: string) => string): unknown {
  if (typeof value === 'string') {
    return redact(value);
  }

  if (Array.isArray(value)) {
    return value.map((item) => redactUnknown(item, redact));
  }

  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, redactUnknown(child, redact)]));
  }

  return value;
}

function recordField(record: Record<string, unknown>, name: string): Record<string, unknown> | undefined {
  const value = record[name];
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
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

function numberField(record: Record<string, unknown>, name: string): number | undefined {
  const value = record[name];
  return typeof value === 'number' && Number.isInteger(value) ? value : undefined;
}

function compactObject<T extends Record<string, unknown>>(input: T): Record<string, unknown> {
  return Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined && value !== ''));
}

function compactDefinedObject<T extends Record<string, unknown>>(input: T): Record<string, unknown> {
  return Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined));
}
