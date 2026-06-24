import { describe, expect, it } from 'vitest';

import { buildGitAuthEnvironment, parseGitHubRepoUrl } from '../../src/git/index.js';
import { WORKER_GIT_ASKPASS_PATH } from '../../src/workers/index.js';

describe('GitHub repository URL parser', () => {
  it('extracts owner/repo and normalized clone URL for GitHub HTTPS repositories', () => {
    expect(parseGitHubRepoUrl('https://github.com/example/repo')).toEqual({
      owner: 'example',
      repo: 'repo',
      repoWithOwner: 'example/repo',
      normalizedUrl: 'https://github.com/example/repo',
      cloneUrl: 'https://github.com/example/repo',
    });

    expect(parseGitHubRepoUrl(' https://github.com/Example-Org/repo.name.git ')).toMatchObject({
      owner: 'Example-Org',
      repo: 'repo.name',
      repoWithOwner: 'Example-Org/repo.name',
      cloneUrl: 'https://github.com/Example-Org/repo.name',
    });
  });

  it('rejects invalid GitHub repository URL forms', () => {
    for (const value of [
      'http://github.com/example/repo',
      'https://gitlab.com/example/repo',
      'https://token@github.com/example/repo',
      'https://github.com/example/repo/tree/main',
      'https://github.com/example',
      'https://github.com/example/repo?tab=readme',
      'not a url',
    ]) {
      expect(() => parseGitHubRepoUrl(value), value).toThrow();
    }
  });
});

describe('Git askpass environment', () => {
  it('uses Agent GITHUB_TOKEN before the server token and redacts token values', () => {
    const auth = buildGitAuthEnvironment({
      agentEnvVars: { GITHUB_TOKEN: 'agent-secret-token' },
      serverGithubToken: 'server-secret-token',
      askPassPath: WORKER_GIT_ASKPASS_PATH,
    });

    expect(auth.tokenSource).toBe('agent');
    expect(auth.env).toMatchObject({
      GIT_ASKPASS: WORKER_GIT_ASKPASS_PATH,
      GIT_TERMINAL_PROMPT: '0',
      PI_CLOUD_GITHUB_TOKEN: 'agent-secret-token',
      GITHUB_ACTOR: 'x-access-token',
    });
    expect(JSON.stringify(auth.redactedEnv)).not.toContain('agent-secret-token');
    expect(auth.redact('agent-secret-token and server-secret-token')).toBe('[REDACTED] and [REDACTED]');
  });

  it('falls back to the server token and supports public repositories with no token', () => {
    const serverAuth = buildGitAuthEnvironment({
      agentEnvVars: {},
      serverGithubToken: 'server-secret-token',
      askPassPath: WORKER_GIT_ASKPASS_PATH,
    });
    expect(serverAuth.tokenSource).toBe('server');
    expect(serverAuth.env.PI_CLOUD_GITHUB_TOKEN).toBe('server-secret-token');
    expect(serverAuth.redactedEnv.PI_CLOUD_GITHUB_TOKEN).toBe('[REDACTED]');

    const publicAuth = buildGitAuthEnvironment({ agentEnvVars: {}, askPassPath: WORKER_GIT_ASKPASS_PATH });
    expect(publicAuth.tokenSource).toBe('none');
    expect(publicAuth.env).toEqual({ GIT_ASKPASS: WORKER_GIT_ASKPASS_PATH, GIT_TERMINAL_PROMPT: '0' });
  });
});
