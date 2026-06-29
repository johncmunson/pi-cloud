import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import {
  AgentDetailContent,
  buildCreateRunPayload,
  getAgentDetailInvalidationKeys,
  getCreateRunRedirect,
  isLatestRunBusy,
  removeAgentFromListCache,
} from './AgentDetailPage';
import type { Agent, CreateRunResponse, RunSummary } from '../api/client';

describe('AgentDetailContent', () => {
  it('renders agent metadata without exposing environment variable values', () => {
    const html = renderAgentDetail();

    expect(html).toContain('https://github.com/example/widgets');
    expect(html).toContain('main');
    expect(html).toContain('pi/retry-work');
    expect(html).toContain('claude-sonnet-4');
    expect(html).toContain('pnpm install');
    expect(html).toContain('4096 MiB');
    expect(html).toContain('hot');
    expect(html).toContain('GITHUB_TOKEN');
    expect(html).toContain('NODE_ENV');
    expect(html).not.toContain('ghp_secret');
  });

  it('renders run history links to run detail routes', () => {
    const html = renderAgentDetail({ runs: [run({ id: 'run_456' })] });

    expect(html).toContain('href="/agents/agent_123/runs/run_456"');
  });

  it.each(['CREATING', 'RUNNING'] satisfies RunSummary['status'][])(
    'disables follow-up submission when the latest run is %s',
    (status) => {
      const html = renderAgentDetail({ agent: agent({ latestRun: run({ status }) }), followUpPrompt: 'Continue' });

      expect(isLatestRunBusy(run({ status }))).toBe(true);
      expect(html).toContain(`latest run is ${status}`);
      expect(html).toMatch(/<button[^>]*disabled=""[^>]*aria-label="Submit follow-up prompt"|<button[^>]*aria-label="Submit follow-up prompt"[^>]*disabled=""/);
    },
  );

  it('displays agent_busy and other follow-up errors clearly', () => {
    const html = renderAgentDetail({
      followUpError: {
        code: 'agent_busy',
        message: 'Agent already has an active Run',
        phase: 'agent',
        retryable: true,
        status: 409,
      },
    });

    expect(html).toContain('Agent already has an active Run');
    expect(html).toContain('agent_busy');
    expect(html).toContain('HTTP 409');
  });

  it('requires explicit confirmation before delete is enabled', () => {
    const blockedHtml = renderAgentDetail({ deleteConfirmation: '' });
    const confirmedHtml = renderAgentDetail({ deleteConfirmation: 'DELETE' });

    expect(blockedHtml).toMatch(/<button[^>]*disabled=""[^>]*aria-label="Delete agent"|<button[^>]*aria-label="Delete agent"[^>]*disabled=""/);
    expect(confirmedHtml).toMatch(/<button[^>]*aria-label="Delete agent"/);
    expect(confirmedHtml).not.toMatch(/<button[^>]*disabled=""[^>]*aria-label="Delete agent"|<button[^>]*aria-label="Delete agent"[^>]*disabled=""/);
  });
});

describe('agent detail helpers', () => {
  it('builds a trimmed follow-up payload', () => {
    expect(buildCreateRunPayload(' Fix the next issue ')).toEqual({ prompt: { text: 'Fix the next issue' } });
    expect(buildCreateRunPayload('   ')).toBeNull();
  });

  it('returns the new run redirect and invalidation keys for successful follow-up submission', () => {
    expect(getCreateRunRedirect(createRunResponse(), 'agent_123')).toBe('/agents/agent_123/runs/run_789');
    expect(getAgentDetailInvalidationKeys('agent_123')).toEqual([
      ['agents'],
      ['agents', 'agent_123'],
      ['agents', 'agent_123', 'runs'],
    ]);
  });

  it('removes a deleted agent from the cached agents list', () => {
    const remainingAgent = agent({ id: 'agent_999', name: 'Keep me' });

    expect(removeAgentFromListCache([agent(), remainingAgent], 'agent_123')).toEqual([remainingAgent]);
  });
});

function renderAgentDetail(overrides: Partial<Parameters<typeof AgentDetailContent>[0]> = {}): string {
  return renderToStaticMarkup(
    createElement(
      MemoryRouter,
      { initialEntries: ['/agents/agent_123'] },
      createElement(AgentDetailContent, {
        agent: agent(),
        agentError: null,
        deleteConfirmation: 'DELETE',
        deleteError: null,
        followUpError: null,
        followUpPrompt: 'Continue work',
        isDeletingAgent: false,
        isLoadingAgent: false,
        isLoadingRuns: false,
        isSubmittingFollowUp: false,
        runs: [run()],
        runsError: null,
        onDeleteAgent: noop,
        onDeleteConfirmationChange: noop,
        onFollowUpPromptChange: noop,
        onFollowUpSubmit: noop,
        ...overrides,
      }),
    ),
  );
}

function noop() {}

function agent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: 'agent_123',
    name: 'Retry work',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T03:04:05.000Z',
    repo: {
      url: 'https://github.com/example/widgets',
      startingRef: 'main',
      resolvedStartingRef: 'main',
      baseCommit: '0123456789abcdef0123456789abcdef01234567',
    },
    model: 'claude-sonnet-4',
    branch: {
      name: 'pi/retry-work',
      explicit: true,
      baseCommit: '0123456789abcdef0123456789abcdef01234567',
      startingRef: 'main',
      resolvedStartingRef: 'main',
      remoteExists: false,
      createdAt: '2026-01-01T00:10:00.000Z',
    },
    envVarNames: ['GITHUB_TOKEN', 'NODE_ENV'],
    runtime: {
      setupCommand: 'pnpm install',
      workerImage: 'ghcr.io/example/pi-cloud-worker:latest',
      resourceLimits: {
        cpus: 2,
        memoryMiB: 4096,
        pids: 1024,
        runTimeoutSeconds: 7200,
        containerIdleTtlSeconds: 14400,
      },
    },
    worker: {
      state: 'hot',
      containerId: 'container_123',
      image: 'ghcr.io/example/pi-cloud-worker:latest',
      idleExpiresAt: '2026-01-02T07:04:05.000Z',
      coldStart: false,
    },
    latestRun: run({ status: 'FINISHED' }),
    ...overrides,
  };
}

function run(overrides: Partial<RunSummary> = {}): RunSummary {
  return {
    id: 'run_456',
    agentId: 'agent_123',
    status: 'FINISHED',
    createdAt: '2026-01-02T03:00:00.000Z',
    updatedAt: '2026-01-02T03:04:00.000Z',
    startedAt: '2026-01-02T03:00:10.000Z',
    finishedAt: '2026-01-02T03:04:00.000Z',
    promptPreview: 'Fix the bug',
    branch: { name: 'pi/retry-work' },
    ...overrides,
  };
}

function createRunResponse(): CreateRunResponse {
  return {
    run: {
      id: 'run_789',
      agentId: 'agent_123',
      status: 'CREATING',
      createdAt: '2026-01-03T00:00:00.000Z',
      updatedAt: '2026-01-03T00:00:00.000Z',
      prompt: { text: 'Continue' },
    },
  };
}
