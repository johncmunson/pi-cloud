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
});

describe('Pi RPC public event mapper', () => {
  it('suppresses thinking events unless they are enabled', () => {
    expect(mapPiRpcEventToPublicEvents({ type: 'thinking_delta', text: 'hidden' }, { exposeThinkingEvents: false })).toEqual([]);
    expect(mapPiRpcEventToPublicEvents({ type: 'thinking_delta', text: 'visible' }, { exposeThinkingEvents: true })).toEqual([
      { eventName: 'thinking', data: { text: 'visible' } },
    ]);
  });

  it('maps assistant deltas and tool lifecycle records to public events', () => {
    expect(mapPiRpcEventToPublicEvents({ type: 'text_delta', text: 'hello' }, { exposeThinkingEvents: false })).toEqual([
      { eventName: 'assistant', data: { text: 'hello' } },
    ]);
    expect(
      mapPiRpcEventToPublicEvents(
        { type: 'tool_start', toolCallId: 'call-1', toolName: 'bash', message: 'running' },
        { exposeThinkingEvents: false },
      ),
    ).toEqual([{ eventName: 'tool_call', data: { type: 'tool_start', toolCallId: 'call-1', name: 'bash', status: 'tool_start', message: 'running' } }]);
  });

  it('redacts secrets from public assistant and tool events', () => {
    const redact = (value: string): string => value.replaceAll('secret-token', '[REDACTED]');
    expect(mapPiRpcEventToPublicEvents({ type: 'text_delta', text: 'uses secret-token' }, { exposeThinkingEvents: false, redact })).toEqual([
      { eventName: 'assistant', data: { text: 'uses [REDACTED]' } },
    ]);
    expect(
      mapPiRpcEventToPublicEvents(
        { type: 'tool_start', toolName: 'bash', message: 'echo secret-token' },
        { exposeThinkingEvents: false, redact },
      ),
    ).toEqual([{ eventName: 'tool_call', data: { type: 'tool_start', name: 'bash', status: 'tool_start', message: 'echo [REDACTED]' } }]);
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
