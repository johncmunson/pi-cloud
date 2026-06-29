import { describe, expect, it } from 'vitest';
import {
  buildCreateAgentPayload,
  getCreateAgentRedirect,
  validateCreateAgentForm,
  type CreateAgentFormValues,
} from './NewAgentPage';
import type { CreateAgentResponse } from '../api/client';

describe('create agent form helpers', () => {
  it('enforces required fields before submission', () => {
    expect(validateCreateAgentForm(formValues({ repoUrl: ' ', promptText: '' }))).toMatchObject({
      repoUrl: 'Repository URL is required.',
      promptText: 'Initial prompt is required.',
    });
  });

  it('excludes empty strings, empty optional objects, and undefined values from the payload', () => {
    const payload = buildCreateAgentPayload(
      formValues({
        repoUrl: ' https://github.com/example/widgets ',
        promptText: ' Fix the bug ',
        name: '',
        startingRef: ' ',
        model: '',
        branchName: undefined as unknown as string,
        envVars: [
          { key: '', value: '' },
          { key: '   ', value: '   ' },
        ],
        resourceLimits: {
          cpus: '',
          memoryMiB: undefined,
        },
      }),
    );

    expect(payload).toEqual({
      prompt: { text: 'Fix the bug' },
      repo: { url: 'https://github.com/example/widgets' },
    });
    expect(payload).not.toHaveProperty('envVars');
    expect(payload).not.toHaveProperty('resourceLimits');
  });

  it('includes populated environment variables and resource limits', () => {
    const payload = buildCreateAgentPayload(
      formValues({
        repoUrl: 'https://github.com/example/widgets',
        promptText: 'Add tests',
        name: 'Test agent',
        startingRef: 'main',
        model: 'claude-sonnet-4',
        branchName: 'pi/add-tests',
        setupCommand: 'pnpm install',
        workerImage: 'pi-cloud-worker:latest',
        envVars: [
          { key: 'GITHUB_TOKEN', value: 'secret' },
          { key: '', value: '' },
        ],
        resourceLimits: {
          cpus: '2.5',
          memoryMiB: '4096',
          pids: '1024',
          runTimeoutSeconds: '7200',
          containerIdleTtlSeconds: '0',
        },
      }),
    );

    expect(payload).toEqual({
      prompt: { text: 'Add tests' },
      repo: { url: 'https://github.com/example/widgets', startingRef: 'main' },
      name: 'Test agent',
      model: 'claude-sonnet-4',
      branchName: 'pi/add-tests',
      setupCommand: 'pnpm install',
      workerImage: 'pi-cloud-worker:latest',
      envVars: { GITHUB_TOKEN: 'secret' },
      resourceLimits: {
        cpus: 2.5,
        memoryMiB: 4096,
        pids: 1024,
        runTimeoutSeconds: 7200,
        containerIdleTtlSeconds: 0,
      },
    });
  });

  it('redirects successful creation to the new run page', () => {
    expect(getCreateAgentRedirect(createAgentResponse())).toBe('/agents/agent_123/runs/run_456');
  });
});

function formValues(overrides: Partial<CreateAgentFormValues>): CreateAgentFormValues {
  return {
    name: '',
    repoUrl: 'https://github.com/example/widgets',
    startingRef: '',
    promptText: 'Do work',
    model: '',
    branchName: '',
    envVars: [{ key: '', value: '' }],
    setupCommand: '',
    workerImage: '',
    resourceLimits: {},
    ...overrides,
  };
}

function createAgentResponse(): CreateAgentResponse {
  return {
    agent: {
      id: 'agent_123',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      repo: { url: 'https://github.com/example/widgets' },
      model: 'claude-sonnet-4',
      envVarNames: [],
      runtime: {},
      worker: { state: 'none' },
      latestRun: null,
    },
    run: {
      id: 'run_456',
      agentId: 'agent_123',
      status: 'CREATING',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      prompt: { text: 'Do work' },
    },
  };
}
