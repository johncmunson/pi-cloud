import { describe, expect, it } from 'vitest';

import { buildTerminalRunResult } from '../../src/orchestration/index.js';
import type { AgentRecord, RunRecord } from '../../src/persistence/index.js';

describe('terminal Run result builder', () => {
  it('handles successful commit finalization metadata', () => {
    const result = buildTerminalRunResult({
      agent: agentRecord({ branchName: 'pi/example-123', baseCommit: 'base' }),
      run: runRecord(),
      assistantText: 'Implemented the change.',
      artifacts: {
        branch: {
          runId: 'run-example',
          branchName: 'pi/example-123',
          explicit: false,
          generated: true,
          baseCommit: 'base',
          startingRef: 'main',
          headCommit: 'base',
        },
        finalization: {
          runId: 'run-example',
          branchName: 'pi/example-123',
          success: true,
          noChanges: false,
          baseCommit: 'base',
          headCommit: 'commit',
          commitSha: 'commit',
          pushed: true,
          remote: 'origin/pi/example-123',
          push: { stderr: { text: 'not exposed' } },
        },
      },
    });

    expect(result.status).toBe('FINISHED');
    expect(result.finalAssistantText).toBe('Implemented the change.');
    expect(result.result).toMatchObject({ commitSha: 'commit', noChanges: false, branchName: 'pi/example-123' });
    expect(JSON.stringify(result.result)).not.toContain('not exposed');
  });

  it('handles successful no-change finalization without a commit SHA', () => {
    const result = buildTerminalRunResult({
      agent: agentRecord({ branchName: 'pi/no-change', baseCommit: 'base' }),
      run: runRecord(),
      artifacts: {
        finalization: {
          runId: 'run-example',
          branchName: 'pi/no-change',
          success: true,
          noChanges: true,
          baseCommit: 'base',
          headCommit: 'base',
          pushed: false,
        },
      },
    });

    expect(result.status).toBe('FINISHED');
    expect(result.result).toMatchObject({ noChanges: true, pushed: false });
    expect(result.result).not.toHaveProperty('commitSha');
  });

  it('maps lifecycle errors to terminal ERROR results', () => {
    const result = buildTerminalRunResult({
      agent: agentRecord(),
      run: runRecord(),
      artifacts: {
        error: {
          runId: 'run-example',
          code: 'setup_failed',
          message: 'Setup command failed',
          phase: 'setup',
          retryable: false,
          details: { stderr: 'not exposed' },
        },
      },
    });

    expect(result.status).toBe('ERROR');
    expect(result.error).toEqual({ code: 'setup_failed', message: 'Setup command failed', phase: 'setup', retryable: false });
    expect(result.result).toMatchObject({ status: 'ERROR', statusReason: 'setup_failed' });
    expect(JSON.stringify(result.result)).not.toContain('not exposed');
  });
});

function agentRecord(overrides: Partial<AgentRecord> = {}): AgentRecord {
  const now = '2026-06-23T00:00:00.000Z';
  return {
    id: 'agent-example',
    repoUrl: 'https://github.com/example/repo',
    branchIsExplicit: false,
    model: 'pi-model',
    workerImage: 'pi-cloud-worker:latest',
    resourceLimits: {},
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function runRecord(overrides: Partial<RunRecord> = {}): RunRecord {
  const now = '2026-06-23T00:00:00.000Z';
  return {
    id: 'run-example',
    agentId: 'agent-example',
    promptText: 'Prompt',
    status: 'RUNNING',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}
