import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { createSqliteEventSink, mapPiRpcEventToPublicEvents } from '../../src/events/index.js';
import { initializePersistence } from '../../src/persistence/index.js';

describe('SQLite event sink', () => {
  it('assigns monotonic sequence IDs per Run under concurrent writes', async () => {
    await withTempPersistence(async ({ repositories }) => {
      const agent = repositories.agents.create({
        repoUrl: 'https://github.com/example/repo',
        model: 'pi-model',
        workerImage: 'pi-cloud-worker:latest',
      });
      const run = repositories.runs.create({ agentId: agent.id, promptText: 'Prompt' });
      const sink = createSqliteEventSink({ repositories });

      await Promise.all(
        Array.from({ length: 10 }, async (_, index) => {
          sink.appendStatus(run.id, { status: 'RUNNING', phase: `phase-${index}` });
        }),
      );

      const events = repositories.runEvents.listForRun(run.id);
      expect(events.map((event) => event.sequence)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    });
  });

  it('defaults terminal done events to the Run ID and terminal status', async () => {
    await withTempPersistence(async ({ repositories }) => {
      const agent = repositories.agents.create({
        repoUrl: 'https://github.com/example/repo',
        model: 'pi-model',
        workerImage: 'pi-cloud-worker:latest',
      });
      const run = repositories.runs.create({ agentId: agent.id, promptText: 'Prompt' });
      const sink = createSqliteEventSink({ repositories });

      sink.appendTerminalEvents(run.id, { status: 'FINISHED' });

      const done = repositories.runEvents.listForRun(run.id).find((event) => event.eventName === 'done');
      expect(done?.data).toEqual({ runId: run.id, status: 'FINISHED' });
    });
  });
});

describe('Pi RPC public event mapper', () => {
  it('suppresses thinking events unless they are enabled', () => {
    expect(mapPiRpcEventToPublicEvents({ type: 'thinking_delta', text: 'hidden' }, { exposeThinkingEvents: false })).toEqual([]);
    expect(mapPiRpcEventToPublicEvents({ type: 'thinking_delta', text: 'visible' }, { exposeThinkingEvents: true })).toEqual([
      { eventName: 'thinking', data: { text: 'visible' } },
    ]);
    expect(
      mapPiRpcEventToPublicEvents(
        { type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'nested hidden' } },
        { exposeThinkingEvents: false },
      ),
    ).toEqual([]);
    expect(
      mapPiRpcEventToPublicEvents(
        { type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'nested visible' } },
        { exposeThinkingEvents: true },
      ),
    ).toEqual([{ eventName: 'thinking', data: { text: 'nested visible' } }]);
  });

  it('maps assistant deltas and tool lifecycle records to public events', () => {
    expect(mapPiRpcEventToPublicEvents({ type: 'text_delta', text: 'hello' }, { exposeThinkingEvents: false })).toEqual([
      { eventName: 'assistant', data: { text: 'hello' } },
    ]);
    expect(
      mapPiRpcEventToPublicEvents(
        { type: 'tool_start', toolCallId: 'call-1', toolName: 'bash', input: { command: 'echo hi' } },
        { exposeThinkingEvents: false },
      ),
    ).toEqual([{ eventName: 'tool_call', data: { id: 'call-1', name: 'bash', status: 'started', input: { command: 'echo hi' } } }]);
  });

  it('maps current Pi AgentSessionEvent assistant text envelopes', () => {
    expect(
      mapPiRpcEventToPublicEvents(
        {
          type: 'message_update',
          message: { role: 'assistant' },
          assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'hello from Pi' },
        },
        { exposeThinkingEvents: false },
      ),
    ).toEqual([{ eventName: 'assistant', data: { text: 'hello from Pi' } }]);
  });

  it('maps current Pi tool execution events to public tool_call events', () => {
    expect(
      mapPiRpcEventToPublicEvents(
        { type: 'tool_execution_start', toolCallId: 'toolu-1', toolName: 'read', args: { path: 'README.md' } },
        { exposeThinkingEvents: false },
      ),
    ).toEqual([{ eventName: 'tool_call', data: { id: 'toolu-1', name: 'read', status: 'started', input: { path: 'README.md' } } }]);

    expect(
      mapPiRpcEventToPublicEvents(
        { type: 'tool_execution_update', toolCallId: 'toolu-1', toolName: 'read', args: { path: 'README.md' }, partialResult: 'partial output' },
        { exposeThinkingEvents: false },
      ),
    ).toEqual([
      {
        eventName: 'tool_call',
        data: { id: 'toolu-1', name: 'read', status: 'running', input: { path: 'README.md' }, output: 'partial output' },
      },
    ]);

    expect(
      mapPiRpcEventToPublicEvents(
        { type: 'tool_execution_end', toolCallId: 'toolu-1', toolName: 'read', result: 'done', isError: false },
        { exposeThinkingEvents: false },
      ),
    ).toEqual([{ eventName: 'tool_call', data: { id: 'toolu-1', name: 'read', status: 'completed', output: 'done' } }]);

    expect(
      mapPiRpcEventToPublicEvents(
        { type: 'tool_execution_end', toolCallId: 'toolu-2', toolName: 'bash', result: 'exit 1', isError: true },
        { exposeThinkingEvents: false },
      ),
    ).toEqual([{ eventName: 'tool_call', data: { id: 'toolu-2', name: 'bash', status: 'failed', output: 'exit 1' } }]);
  });

  it('maps model tool-call events nested inside message_update envelopes', () => {
    expect(
      mapPiRpcEventToPublicEvents(
        {
          type: 'message_update',
          assistantMessageEvent: {
            type: 'toolcall_end',
            contentIndex: 0,
            toolCall: { type: 'toolCall', id: 'toolu-3', name: 'edit', arguments: { path: 'src/index.ts' } },
            partial: { role: 'assistant', content: [{ type: 'toolCall', id: 'toolu-3', name: 'edit', arguments: { path: 'src/index.ts' } }] },
          },
        },
        { exposeThinkingEvents: false },
      ),
    ).toEqual([
      {
        eventName: 'tool_call',
        data: { id: 'toolu-3', name: 'edit', status: 'completed', input: { path: 'src/index.ts' } },
      },
    ]);
  });

  it('normalizes public tool statuses without leaking raw values', () => {
    expect(
      mapPiRpcEventToPublicEvents({ type: 'tool_delta', id: 'call-1', name: 'read' }, { exposeThinkingEvents: false })[0]?.data,
    ).toMatchObject({ id: 'call-1', name: 'read', status: 'running' });
    expect(
      mapPiRpcEventToPublicEvents({ type: 'tool_result', id: 'call-1', name: 'read', status: 'unexpected_raw', output: 'file contents' }, { exposeThinkingEvents: false })[0]?.data,
    ).toMatchObject({ id: 'call-1', name: 'read', status: 'completed', output: 'file contents' });
    expect(
      mapPiRpcEventToPublicEvents({ type: 'tool_error', tool_call_id: 'call-2', tool_name: 'bash', output: 'exit 1' }, { exposeThinkingEvents: false })[0]?.data,
    ).toMatchObject({ id: 'call-2', name: 'bash', status: 'failed', output: 'exit 1' });
    expect(
      mapPiRpcEventToPublicEvents({ type: 'tool_weird_internal_phase', id: 'call-3', name: 'custom' }, { exposeThinkingEvents: false })[0]?.data,
    ).toEqual({ id: 'call-3', name: 'custom' });
  });

  it('redacts secrets from public assistant and structured tool input/output events', () => {
    const redact = (value: string): string => value.replaceAll('secret-token', '[REDACTED]');
    expect(mapPiRpcEventToPublicEvents({ type: 'text_delta', text: 'uses secret-token' }, { exposeThinkingEvents: false, redact })).toEqual([
      { eventName: 'assistant', data: { text: 'uses [REDACTED]' } },
    ]);
    expect(
      mapPiRpcEventToPublicEvents(
        { type: 'tool_start', toolName: 'bash', input: { command: 'echo secret-token' }, output: ['secret-token'] },
        { exposeThinkingEvents: false, redact },
      ),
    ).toEqual([
      {
        eventName: 'tool_call',
        data: { name: 'bash', status: 'started', input: { command: 'echo [REDACTED]' }, output: ['[REDACTED]'] },
      },
    ]);
  });
});

async function withTempPersistence(
  fn: (context: { readonly repositories: ReturnType<typeof initializePersistence>['repositories'] }) => Promise<void>,
): Promise<void> {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-cloud-events-'));
  const persistence = initializePersistence({ dataDir, encryptionKey: 'x'.repeat(32), reconcileActiveRuns: false });
  try {
    await fn({ repositories: persistence.repositories });
  } finally {
    persistence.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
}
