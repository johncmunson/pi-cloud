import { describe, expect, it } from 'vitest';
import { createSseParser, streamRunEvents, type ParsedSseEvent, type RunStreamEvent } from './stream';

describe('SseParser', () => {
  it('handles chunk boundaries, comments, multiline data, id, event, and retry lines', () => {
    const events: ParsedSseEvent[] = [];
    const retryDelays: number[] = [];
    const parser = createSseParser({
      onEvent: (event) => events.push(event),
      onRetry: (retryDelayMs) => retryDelays.push(retryDelayMs),
    });

    parser.feed(': heartbeat comment\n');
    parser.feed('id: run_1:1\nevent: ass');
    parser.feed('istant\nretry: 2500\ndata: hello\ndata: world\n\n');
    parser.feed('event: status\r\ndata: {"status":"RUNNING",\r\ndata: "message":"split json"}\r\n\r\n');
    parser.close();

    expect(retryDelays).toEqual([2500]);
    expect(events).toEqual([
      { id: 'run_1:1', event: 'assistant', data: 'hello\nworld' },
      { id: 'run_1:1', event: 'status', data: '{"status":"RUNNING",\n"message":"split json"}' },
    ]);
  });
});

describe('streamRunEvents', () => {
  it('deduplicates event IDs after reconnect and sends Last-Event-ID', async () => {
    const events: RunStreamEvent[] = [];
    const requestHeaders: Headers[] = [];
    let requestCount = 0;

    const fetchImpl: typeof fetch = async (_input, init) => {
      requestHeaders.push(new Headers(init?.headers));
      requestCount += 1;

      if (requestCount === 1) {
        return new Response(erroringStream([
          'id: run_1:1\nevent: assistant\ndata: {"text":"first"}\n\n',
          'id: run_1:2\nevent: assistant\ndata: {"text":"second"}\n\n',
        ]));
      }

      return new Response(streamFromChunks([
        'id: run_1:2\nevent: assistant\ndata: {"text":"duplicate"}\n\n',
        'id: run_1:3\nevent: done\ndata: {"runId":"run_1","status":"FINISHED"}\n\n',
      ]));
    };

    const result = await streamRunEvents({
      agentId: 'agent_1',
      runId: 'run_1',
      token: 'secret-token',
      fetch: fetchImpl,
      retryDelayMs: 0,
      onEvent: (event) => events.push(event),
    });

    expect(result).toEqual({ reason: 'done', lastEventId: 'run_1:3' });
    expect(requestHeaders).toHaveLength(2);
    expect(requestHeaders[0]?.get('Authorization')).toBe('Bearer secret-token');
    expect(requestHeaders[0]?.has('Last-Event-ID')).toBe(false);
    expect(requestHeaders[1]?.get('Last-Event-ID')).toBe('run_1:2');
    expect(events.map((event) => [event.id, event.event, event.data])).toEqual([
      ['run_1:1', 'assistant', { text: 'first' }],
      ['run_1:2', 'assistant', { text: 'second' }],
      ['run_1:3', 'done', { runId: 'run_1', status: 'FINISHED' }],
    ]);
  });

  it('closes on done without reconnecting', async () => {
    const events: RunStreamEvent[] = [];
    let requestCount = 0;

    const result = await streamRunEvents({
      agentId: 'agent_1',
      runId: 'run_1',
      token: 'secret-token',
      fetch: async () => {
        requestCount += 1;
        return new Response(streamFromChunks(['id: run_1:1\nevent: done\ndata: {"runId":"run_1","status":"FINISHED"}\n\n']));
      },
      retryDelayMs: 0,
      onEvent: (event) => events.push(event),
    });

    expect(result.reason).toBe('done');
    expect(requestCount).toBe(1);
    expect(events).toHaveLength(1);
    expect(events[0]?.event).toBe('done');
  });
});

function streamFromChunks(chunks: readonly string[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(new TextEncoder().encode(chunk));
      }
      controller.close();
    },
  });
}

function erroringStream(chunks: readonly string[]): ReadableStream<Uint8Array> {
  let index = 0;
  return new ReadableStream({
    pull(controller) {
      const chunk = chunks[index];
      index += 1;
      if (chunk !== undefined) {
        controller.enqueue(new TextEncoder().encode(chunk));
        return;
      }

      controller.error(new Error('temporary disconnect'));
    },
  });
}
