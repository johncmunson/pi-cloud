import { describe, expect, it } from 'vitest';
import { INITIAL_RUN_STREAM_STATE, applyRunStreamEvent, startRunStreamSubscription, type RunStreamState } from './useRunStream';

describe('applyRunStreamEvent', () => {
  it('accumulates stream events into run stream state', () => {
    let state = INITIAL_RUN_STREAM_STATE;

    state = applyRunStreamEvent(state, {
      id: 'run_1:1',
      event: 'status',
      data: { status: 'RUNNING', phase: 'agent_execution', message: 'Working' },
      rawData: '{}',
    });
    state = applyRunStreamEvent(state, {
      id: 'run_1:2',
      event: 'assistant',
      data: { text: 'Hello' },
      rawData: '{}',
    });
    state = applyRunStreamEvent(state, {
      id: 'run_1:3',
      event: 'done',
      data: { runId: 'run_1', status: 'FINISHED' },
      rawData: '{}',
    });

    expect(state.status).toBe('FINISHED');
    expect(state.statusEvents).toEqual([{ status: 'RUNNING', phase: 'agent_execution', message: 'Working' }]);
    expect(state.assistantText).toEqual(['Hello']);
    expect(state.done).toEqual({ runId: 'run_1', status: 'FINISHED' });
    expect(state.lastEventId).toBe('run_1:3');
  });
});

describe('startRunStreamSubscription', () => {
  it('aborts the stream request when the subscription is cleaned up on unmount', async () => {
    let requestSignal: AbortSignal | undefined;
    const states: RunStreamState[] = [];

    const fetchImpl: typeof fetch = async (_input, init) => {
      requestSignal = init?.signal as AbortSignal | undefined;
      return await new Promise<Response>((_resolve, reject) => {
        requestSignal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
      });
    };

    const cleanup = startRunStreamSubscription({
      agentId: 'agent_1',
      runId: 'run_1',
      token: 'secret-token',
      enabled: true,
      fetch: fetchImpl,
      onState: (updater) => {
        states.push(updater(states.at(-1) ?? INITIAL_RUN_STREAM_STATE));
      },
    });

    await Promise.resolve();
    cleanup();
    await Promise.resolve();

    expect(requestSignal?.aborted).toBe(true);
    expect(states[0]?.isStreaming).toBe(true);
  });
});
