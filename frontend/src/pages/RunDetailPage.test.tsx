import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import { INITIAL_RUN_STREAM_STATE, type RunStreamState } from '../hooks/useRunStream';
import {
  RunDetailContent,
  getRunDetailInvalidationKeys,
  getUnknownResultFields,
  invalidateRunDetailQueries,
  isRunActive,
  mergeRunWithStream,
} from './RunDetailPage';
import type { Run } from '../api/client';

describe('RunDetailContent', () => {
  it('renders completed run assistant text and result metadata', () => {
    const html = renderRunDetail({ run: completedRun() });

    expect(html).toContain('Fix the flaky test');
    expect(html).toContain('Implemented the fix and added regression coverage.');
    expect(html).toContain('No changes');
    expect(html).toContain('abcdef1234567890abcdef1234567890abcdef12');
    expect(html).toContain('Fix retry handling');
    expect(html).toContain('https://github.com/example/widgets/pull/1');
    expect(html).toContain('Git state may need review');
  });

  it('renders normalized load errors as an actionable unavailable state', () => {
    const html = renderRunDetail({
      run: undefined,
      runError: {
        code: 'run_not_found',
        message: 'Run not found',
        phase: null,
        retryable: false,
        status: 404,
      },
    });

    expect(html).toContain('Run unavailable');
    expect(html).toContain('Run not found');
    expect(html).toContain('HTTP 404');
    expect(html).toContain('Check the run link and access token');
  });

  it('renders structured failed-run error metadata', () => {
    const html = renderRunDetail({
      run: completedRun({
        status: 'ERROR',
        error: {
          code: 'run_timeout',
          message: 'Run timed out',
          phase: 'agent_execution',
          retryable: true,
        },
        result: {
          status: 'ERROR',
          error: {
            code: 'run_timeout',
            message: 'Run timed out',
            phase: 'agent_execution',
            retryable: true,
          },
        },
      }),
    });

    expect(html).toContain('run_timeout');
    expect(html).toContain('Run timed out');
    expect(html).toContain('agent_execution');
    expect(html).toContain('Retryable');
    expect(html).toContain('HTTP status');
  });

  it('shows cancel action only for active runs', () => {
    const activeHtml = renderRunDetail({ run: completedRun({ status: 'RUNNING', finishedAt: null, result: null }) });
    const terminalHtml = renderRunDetail({ run: completedRun({ status: 'FINISHED' }) });

    expect(isRunActive({ status: 'RUNNING' })).toBe(true);
    expect(isRunActive({ status: 'FINISHED' })).toBe(false);
    expect(activeHtml).toContain('Cancel active run');
    expect(activeHtml).toMatch(/<button[^>]*aria-label="Cancel active run"/);
    expect(terminalHtml).not.toContain('Cancel active run');
  });

  it('renders unknown result fields in the JSON fallback', () => {
    const result = {
      status: 'FINISHED',
      finalAssistantText: 'Done',
      diagnostics: { filesChanged: 3 },
      customFlag: true,
    } as unknown as NonNullable<Run['result']>;
    const html = renderRunDetail({ run: completedRun({ result }) });

    expect(getUnknownResultFields(result)).toEqual({ diagnostics: { filesChanged: 3 }, customFlag: true });
    expect(html).toContain('Additional result fields');
    expect(html).toContain('diagnostics');
    expect(html).toContain('filesChanged');
    expect(html).toContain('customFlag');
  });

  it('renders live stream status, assistant, thinking, and tool-call details', () => {
    const stream: RunStreamState = {
      ...INITIAL_RUN_STREAM_STATE,
      isStreaming: true,
      status: 'RUNNING',
      statusEvents: [{ status: 'RUNNING', phase: 'agent_execution', message: 'Working' }],
      assistantText: ['Live assistant delta'],
      thinkingText: ['Live thinking delta'],
      toolCalls: [{ id: 'live_tool', name: 'read', status: 'completed', input: { path: 'README.md' } }],
    };
    const html = renderRunDetail({
      run: mergeRunWithStream(completedRun({ status: 'RUNNING', result: null, finishedAt: null }), stream),
      runStream: stream,
    });

    expect(html).toContain('Live stream');
    expect(html).toContain('agent_execution');
    expect(html).toContain('Live assistant delta');
    expect(html).toContain('Live thinking delta');
    expect(html).toContain('live_tool');
  });

  it('renders persisted assistant, thinking, and tool-call details when present', () => {
    const result = {
      status: 'FINISHED',
      finalAssistantText: 'Final answer',
      assistantEvents: [{ text: 'Assistant delta' }],
      thinkingEvents: [{ text: 'Reasoning privately' }],
      toolCalls: [
        {
          id: 'tool_1',
          name: 'read',
          status: 'completed',
          input: { path: 'src/index.ts' },
          output: { ok: true },
        },
      ],
    } as unknown as NonNullable<Run['result']>;
    const html = renderRunDetail({ run: completedRun({ result }) });

    expect(html).toContain('Assistant delta');
    expect(html).toContain('Reasoning privately');
    expect(html).toContain('tool_1');
    expect(html).toContain('src/index.ts');
  });
});

describe('run detail helpers', () => {
  it('returns run, agent, and list invalidation keys for cancel and stream completion', () => {
    expect(getRunDetailInvalidationKeys('agent_123', 'run_456')).toEqual([
      ['agents'],
      ['agents', 'agent_123'],
      ['agents', 'agent_123', 'runs'],
      ['agents', 'agent_123', 'runs', 'run_456'],
    ]);
  });

  it('invalidates run detail query keys when the stream completes', async () => {
    const invalidatedKeys: unknown[] = [];
    await invalidateRunDetailQueries(
      {
        invalidateQueries: (filters) => {
          if (filters !== undefined) {
            invalidatedKeys.push(filters.queryKey);
          }
          return Promise.resolve();
        },
      },
      'agent_123',
      'run_456',
    );

    expect(invalidatedKeys).toEqual(getRunDetailInvalidationKeys('agent_123', 'run_456'));
  });
});

function renderRunDetail(overrides: Partial<Parameters<typeof RunDetailContent>[0]> = {}): string {
  return renderToStaticMarkup(
    createElement(
      MemoryRouter,
      { initialEntries: ['/agents/agent_123/runs/run_456'] },
      createElement(RunDetailContent, {
        agentId: 'agent_123',
        cancelError: null,
        isCancelling: false,
        isLoading: false,
        run: completedRun(),
        runError: null,
        runId: 'run_456',
        onCancelRun: noop,
        ...overrides,
      }),
    ),
  );
}

function noop() {}

function completedRun(overrides: Partial<Run> = {}): Run {
  return {
    id: 'run_456',
    agentId: 'agent_123',
    status: 'FINISHED',
    createdAt: '2026-01-02T03:00:00.000Z',
    updatedAt: '2026-01-02T03:04:00.000Z',
    startedAt: '2026-01-02T03:00:10.000Z',
    finishedAt: '2026-01-02T03:04:00.000Z',
    prompt: { text: 'Fix the flaky test' },
    promptPreview: 'Fix the flaky test',
    branch: {
      name: 'pi/retry-work',
      explicit: true,
      baseCommit: '0123456789abcdef0123456789abcdef01234567',
      startingRef: 'main',
      resolvedStartingRef: 'main',
      remoteExists: false,
      createdAt: '2026-01-02T03:00:20.000Z',
    },
    result: {
      status: 'FINISHED',
      noChanges: false,
      branch: {
        name: 'pi/retry-work',
        explicit: true,
        baseCommit: '0123456789abcdef0123456789abcdef01234567',
        remoteExists: false,
      },
      commit: {
        sha: 'abcdef1234567890abcdef1234567890abcdef12',
        message: 'Fix retry handling',
      },
      push: {
        remote: 'origin',
        branch: 'pi/retry-work',
        pushedAt: '2026-01-02T03:03:30.000Z',
        url: 'https://github.com/example/widgets/pull/1',
      },
      finalAssistantText: 'Implemented the fix and added regression coverage.',
      gitUncertainty: 'Git state may need review',
    },
    error: null,
    sessionPath: 'sessions/2026-01-02/session.jsonl',
    ...overrides,
  };
}
