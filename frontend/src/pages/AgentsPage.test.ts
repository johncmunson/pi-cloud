import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import { AgentsListContent } from './AgentsPage';
import type { Agent, NormalizedApiError } from '../api/client';

describe('AgentsListContent', () => {
  it('renders the loading state', () => {
    const html = renderAgentsList({ isLoading: true, error: null });

    expect(html).toContain('Loading agents');
  });

  it('renders the error state', () => {
    const html = renderAgentsList({
      isLoading: false,
      error: {
        code: 'unauthorized',
        message: 'Missing or invalid bearer token',
        phase: 'validation',
        retryable: false,
        status: 401,
      },
    });

    expect(html).toContain('Missing or invalid bearer token');
    expect(html).toContain('HTTP 401');
  });

  it('renders the empty state', () => {
    const html = renderAgentsList({ agents: [], isLoading: false, error: null });

    expect(html).toContain('No agents yet');
    expect(html).toContain('Create your first agent');
  });

  it('renders populated agents with MVP list fields', () => {
    const html = renderAgentsList({ agents: [agent()], isLoading: false, error: null });

    expect(html).toContain('Retry work');
    expect(html).toContain('agent_123');
    expect(html).toContain('https://github.com/example/widgets');
    expect(html).toContain('pi/retry-work');
    expect(html).toContain('claude-sonnet-4');
    expect(html).toContain('hot');
    expect(html).toContain('RUNNING');
    expect(html).toContain('Updated');
  });
});

function renderAgentsList(props: {
  readonly agents?: readonly Agent[];
  readonly error: NormalizedApiError | null;
  readonly isLoading: boolean;
}): string {
  return renderToStaticMarkup(
    createElement(
      MemoryRouter,
      { initialEntries: ['/agents'] },
      createElement(AgentsListContent, {
        agents: props.agents,
        error: props.error,
        isLoading: props.isLoading,
      }),
    ),
  );
}

function agent(): Agent {
  return {
    id: 'agent_123',
    name: 'Retry work',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T03:04:05.000Z',
    repo: {
      url: 'https://github.com/example/widgets',
      startingRef: 'main',
      resolvedStartingRef: 'main',
    },
    model: 'claude-sonnet-4',
    branch: {
      name: 'pi/retry-work',
      explicit: true,
    },
    envVarNames: ['GITHUB_TOKEN'],
    runtime: {},
    worker: {
      state: 'hot',
    },
    latestRun: {
      id: 'run_456',
      agentId: 'agent_123',
      status: 'RUNNING',
      createdAt: '2026-01-02T03:00:00.000Z',
      updatedAt: '2026-01-02T03:04:00.000Z',
    },
  };
}
