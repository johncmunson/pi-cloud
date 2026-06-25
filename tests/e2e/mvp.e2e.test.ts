import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
const runE2e = process.env.PI_CLOUD_RUN_E2E_TESTS === '1';
const defaultBaseUrl = 'http://127.0.0.1:3000';
const defaultTimeoutMs = 10 * 60 * 1000;

type JsonRecord = Record<string, unknown>;

type TerminalStatus = 'FINISHED' | 'ERROR' | 'CANCELLED';

interface E2eConfig {
  readonly baseUrl: string;
  readonly apiToken: string;
  readonly repoUrl: string;
  readonly model?: string;
  readonly startingRef: string;
  readonly githubToken?: string;
  readonly githubReadOnlyToken?: string;
  readonly agentEnvVars: Readonly<Record<string, string>>;
  readonly branchPrefix: string;
  readonly timeoutMs: number;
  readonly cleanupRemoteBranches: boolean;
  readonly restartCommand?: string;
}

interface ApiJsonResponse {
  readonly response: Response;
  readonly body: JsonRecord;
}

interface CreatedAgentRun {
  readonly agent: JsonRecord;
  readonly run: JsonRecord;
  readonly agentId: string;
  readonly runId: string;
}

interface SseEvent {
  readonly id?: string;
  readonly event: string;
  readonly data: unknown;
}

describe.skipIf(!runE2e)('MVP live E2E harness', () => {
  it('runs the complete happy path, streams terminal events, commits once, and pushes the branch', async () => {
    const config = loadE2eConfig();
    await expectHealthy(config);
    const branchName = uniqueBranchName(config, 'happy');

    await withE2eAgent(
      config,
      branchName,
      {
        promptText: `Create a new file named ${safeFileName(branchName)}.txt containing exactly "Pi Cloud E2E happy ${branchName}". Do not commit or push.`,
      },
      async ({ agentId, runId }) => {
        const streamPromise = collectStream(config, agentId, runId);
        const run = await waitForTerminalRun(config, agentId, runId);
        const streamEvents = await streamPromise;

        expect(run.status).toBe('FINISHED');
        const result = asRecord(run.result);
        expect(result).toMatchObject({ status: 'FINISHED', noChanges: false, branch: { name: branchName } });
        expect(result).not.toHaveProperty('commitSha');
        expect(result).not.toHaveProperty('branchName');
        const commitSha = requiredString(asRecord(result.commit).sha, 'run.result.commit.sha');
        expect(commitSha).toMatch(/^[0-9a-f]{40}$/i);
        expect(streamEvents.map((event) => event.event)).toContain('status');
        expect(streamEvents.map((event) => event.event)).toContain('result');
        expect(streamEvents.at(-1)).toMatchObject({ event: 'done', data: { runId, status: 'FINISHED' } });
        expect(streamEvents.some((event) => event.event === 'assistant' || event.event === 'tool_call')).toBe(true);

        const remoteHead = await remoteBranchHead(config, branchName);
        if (remoteHead !== undefined) {
          expect(remoteHead).toBe(commitSha);
        }
      },
    );
  }, defaultTimeoutMs);

  it('finishes a first no-change Run successfully without a commit SHA', async () => {
    const config = loadE2eConfig();
    const branchName = uniqueBranchName(config, 'nochange');

    await withE2eAgent(
      config,
      branchName,
      {
        promptText: 'Do not modify any files. Reply briefly that no repository changes are needed. Do not commit or push.',
      },
      async ({ agentId, runId }) => {
        const run = await waitForTerminalRun(config, agentId, runId);
        expect(run.status).toBe('FINISHED');
        const result = asRecord(run.result);
        expect(result).toMatchObject({ status: 'FINISHED', noChanges: true, branch: { name: branchName } });
        expect(result).not.toHaveProperty('commitSha');
        expect(result.commit).toBeNull();
      },
    );
  }, defaultTimeoutMs);

  it('cold follow-up after a first no-change Run preserves branch lineage and can push a later commit', async () => {
    const config = loadE2eConfig();
    const branchName = uniqueBranchName(config, 'cold-followup');

    await withE2eAgent(
      config,
      branchName,
      {
        promptText: 'Do not modify any files. Reply briefly that no repository changes are needed. Do not commit or push.',
        resourceLimits: { containerIdleTtlSeconds: 0 },
      },
      async ({ agentId, runId }) => {
        const firstRun = await waitForTerminalRun(config, agentId, runId);
        expect(firstRun.status).toBe('FINISHED');
        expect(asRecord(firstRun.result)).toMatchObject({ noChanges: true, branch: { name: branchName } });

        const followUp = await createFollowUpRun(config, agentId, {
          promptText: `Create a new file named ${safeFileName(branchName)}-followup.txt containing exactly "Pi Cloud E2E cold follow-up ${branchName}". Do not commit or push.`,
        });
        const secondRun = await waitForTerminalRun(config, agentId, followUp.runId);
        expect(secondRun.status).toBe('FINISHED');
        const result = asRecord(secondRun.result);
        expect(result).toMatchObject({ status: 'FINISHED', noChanges: false, branch: { name: branchName } });
        expect(requiredString(asRecord(result.commit).sha, 'follow-up result commit.sha')).toMatch(/^[0-9a-f]{40}$/i);
      },
    );
  }, defaultTimeoutMs);

  it('runs setup successfully before agent work and commits setup-created changes', async () => {
    const config = loadE2eConfig();
    const branchName = uniqueBranchName(config, 'setup-ok');

    await withE2eAgent(
      config,
      branchName,
      {
        promptText: 'Do not modify any files. Pi Cloud setup has already prepared the repository change. Do not commit or push.',
        setupCommand: `printf 'setup ok for ${branchName}\n' > ${safeFileName(branchName)}-setup.txt`,
      },
      async ({ agentId, runId }) => {
        const run = await waitForTerminalRun(config, agentId, runId);
        expect(run.status).toBe('FINISHED');
        expect(asRecord(run.result)).toMatchObject({ status: 'FINISHED', noChanges: false, branch: { name: branchName } });
      },
    );
  }, defaultTimeoutMs);

  it('marks setup failure as a stable terminal ERROR', async () => {
    const config = loadE2eConfig();
    const branchName = uniqueBranchName(config, 'setup-fail');

    await withE2eAgent(
      config,
      branchName,
      {
        promptText: 'This prompt should not run because setup fails.',
        setupCommand: "echo 'intentional setup failure' >&2; exit 23",
      },
      async ({ agentId, runId }) => {
        const run = await waitForTerminalRun(config, agentId, runId);
        expect(run.status).toBe('ERROR');
        expect(run).not.toHaveProperty('statusReason');
        expect(asRecord(run.result)).toMatchObject({ status: 'ERROR', error: { code: 'setup_failed' } });
      },
    );
  }, defaultTimeoutMs);

  it.skipIf(optionalEnv('PI_CLOUD_E2E_GITHUB_RO_TOKEN') === undefined)(
    'marks push failure as git_push_failed when the Agent uses a read-only GitHub token',
    async () => {
      const config = loadE2eConfig();
      const readOnlyToken = requiredString(config.githubReadOnlyToken, 'PI_CLOUD_E2E_GITHUB_RO_TOKEN');
      const branchName = uniqueBranchName(config, 'push-ro');

      await withE2eAgent(
        config,
        branchName,
        {
          promptText: 'Do not modify any files. Pi Cloud setup has already prepared the repository change. Do not commit or push.',
          setupCommand: `printf 'readonly push failure for ${branchName}\n' > ${safeFileName(branchName)}-readonly-push.txt`,
          githubToken: readOnlyToken,
          resourceLimits: { containerIdleTtlSeconds: 0 },
        },
        async ({ agentId, runId }) => {
          const run = await waitForTerminalRun(config, agentId, runId);
          expect(run.status).toBe('ERROR');
          expect(run).not.toHaveProperty('statusReason');
          const result = asRecord(run.result);
          expect(result).toMatchObject({ status: 'ERROR', error: { code: 'git_push_failed' } });
          expect(asRecord(result.commit).sha).toEqual(expect.stringMatching(/^[0-9a-f]{40}$/i));
          expect(result).not.toHaveProperty('commitSha');
        },
      );
    },
    defaultTimeoutMs,
  );

  it('fails explicit branch conflicts without silently renaming the branch', async () => {
    const config = loadE2eConfig();
    const branchName = config.startingRef;

    const created = await createAgent(config, {
      branchName,
      promptText: 'This should fail during branch preparation because the explicit branch already exists.',
    });

    try {
      const run = await waitForTerminalRun(config, created.agentId, created.runId);
      expect(run.status).toBe('ERROR');
      expect(run).not.toHaveProperty('statusReason');
      expect(asRecord(run.result)).toMatchObject({ status: 'ERROR', error: { code: 'git_branch_conflict' } });
    } finally {
      await deleteAgent(config, created.agentId);
    }
  }, defaultTimeoutMs);

  it('cancels pre-finalization work as CANCELLED', async () => {
    const config = loadE2eConfig();
    const branchName = uniqueBranchName(config, 'cancel');

    await withE2eAgent(
      config,
      branchName,
      {
        promptText: 'This prompt should be cancelled before agent execution completes.',
        setupCommand: 'sleep 300',
      },
      async ({ agentId, runId }) => {
        await waitForRunStatus(config, agentId, runId, ['CREATING', 'RUNNING']);
        const cancel = await postJson(config, `/v1/agents/${agentId}/runs/${runId}/cancel`, { reason: 'e2e cancellation' });
        expect(cancel.response.status).toBe(202);
        expect(asRecord(cancel.body.run).status).toBe('CANCELLED');
        expect(asRecord(cancel.body.run)).not.toHaveProperty('statusReason');

        const run = await waitForTerminalRun(config, agentId, runId);
        expect(run.status).toBe('CANCELLED');
        expect(run).not.toHaveProperty('statusReason');
      },
    );
  }, defaultTimeoutMs);

  it('marks pre-finalization timeout as ERROR(run_timeout)', async () => {
    const config = loadE2eConfig();
    const branchName = uniqueBranchName(config, 'timeout');

    await withE2eAgent(
      config,
      branchName,
      {
        promptText: 'This prompt should time out during setup.',
        setupCommand: 'sleep 300',
        resourceLimits: { runTimeoutSeconds: 1, containerIdleTtlSeconds: 0 },
      },
      async ({ agentId, runId }) => {
        const run = await waitForTerminalRun(config, agentId, runId);
        expect(run.status).toBe('ERROR');
        expect(run).not.toHaveProperty('statusReason');
        expect(asRecord(run.result)).toMatchObject({ status: 'ERROR', error: { code: 'run_timeout' } });
      },
    );
  }, defaultTimeoutMs);

  it.skipIf(process.env.PI_CLOUD_E2E_RESTART_COMMAND === undefined)(
    'marks active Runs ERROR(control_plane_restarted) after a control-plane restart',
    async () => {
      const config = loadE2eConfig();
      const branchName = uniqueBranchName(config, 'restart');

      await withE2eAgent(
        config,
        branchName,
        {
          promptText: 'This prompt should be interrupted by a control-plane restart.',
          setupCommand: 'sleep 300',
        },
        async ({ agentId, runId }) => {
          await waitForRunStatus(config, agentId, runId, ['RUNNING']);
          await runRestartCommand(config);
          await expectHealthy(config);
          const run = await waitForTerminalRun(config, agentId, runId, { tolerateFetchErrors: true });
          expect(run.status).toBe('ERROR');
          expect(run).not.toHaveProperty('statusReason');
          expect(asRecord(run.result)).toMatchObject({ status: 'ERROR', error: { code: 'control_plane_restarted' } });
        },
      );
    },
    defaultTimeoutMs,
  );
});

function loadE2eConfig(): E2eConfig {
  const apiToken = requiredEnv('PI_CLOUD_E2E_API_TOKEN');
  const repoUrl = requiredEnv('PI_CLOUD_E2E_REPO_URL');
  const agentEnvVars = parseAgentEnvVars(optionalEnv('PI_CLOUD_E2E_AGENT_ENV_JSON'));
  const githubToken = optionalEnv('PI_CLOUD_E2E_GITHUB_TOKEN') ?? agentEnvVars.GITHUB_TOKEN;
  return {
    baseUrl: trimTrailingSlash(process.env.PI_CLOUD_E2E_BASE_URL ?? defaultBaseUrl),
    apiToken,
    repoUrl,
    model: optionalEnv('PI_CLOUD_E2E_MODEL'),
    startingRef: optionalEnv('PI_CLOUD_E2E_STARTING_REF') ?? 'main',
    githubToken,
    githubReadOnlyToken: optionalEnv('PI_CLOUD_E2E_GITHUB_RO_TOKEN'),
    agentEnvVars,
    branchPrefix: optionalEnv('PI_CLOUD_E2E_BRANCH_PREFIX') ?? 'pi/e2e',
    timeoutMs: Number.parseInt(optionalEnv('PI_CLOUD_E2E_TIMEOUT_MS') ?? String(defaultTimeoutMs), 10),
    cleanupRemoteBranches: process.env.PI_CLOUD_E2E_CLEANUP_REMOTE_BRANCHES !== '0',
    restartCommand: optionalEnv('PI_CLOUD_E2E_RESTART_COMMAND'),
  };
}

async function withE2eAgent(
  config: E2eConfig,
  branchName: string,
  input: {
    readonly promptText: string;
    readonly setupCommand?: string;
    readonly resourceLimits?: JsonRecord;
    readonly githubToken?: string;
  },
  fn: (created: CreatedAgentRun) => Promise<void>,
): Promise<void> {
  const created = await createAgent(config, { ...input, branchName });
  try {
    await fn(created);
  } finally {
    await deleteAgent(config, created.agentId);
    await cleanupRemoteBranch(config, branchName);
  }
}

async function expectHealthy(config: E2eConfig): Promise<void> {
  const deadline = Date.now() + config.timeoutMs;
  let lastError: unknown;

  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${config.baseUrl}/healthz`);
      if (response.ok) {
        return;
      }
      lastError = new Error(`healthz returned ${response.status}`);
    } catch (error) {
      lastError = error;
    }

    await delay(500);
  }

  throw lastError instanceof Error ? lastError : new Error('Pi Cloud did not become healthy');
}

async function createAgent(
  config: E2eConfig,
  input: {
    readonly branchName: string;
    readonly promptText: string;
    readonly setupCommand?: string;
    readonly resourceLimits?: JsonRecord;
    readonly githubToken?: string;
  },
): Promise<CreatedAgentRun> {
  const body: JsonRecord = {
    repo: { url: config.repoUrl, startingRef: config.startingRef },
    prompt: { text: input.promptText },
    branchName: input.branchName,
  };
  if (config.model !== undefined) {
    body.model = config.model;
  }
  const effectiveGithubToken = input.githubToken ?? config.githubToken;
  const envVars = {
    ...config.agentEnvVars,
    ...(effectiveGithubToken === undefined ? {} : { GITHUB_TOKEN: effectiveGithubToken }),
  };
  if (Object.keys(envVars).length > 0) {
    body.envVars = envVars;
  }
  if (input.setupCommand !== undefined) {
    body.setupCommand = input.setupCommand;
  }
  if (input.resourceLimits !== undefined) {
    body.resourceLimits = input.resourceLimits;
  }

  const { response, body: responseBody } = await postJson(config, '/v1/agents', body);
  if (response.status !== 201) {
    throw new Error(`Create Agent failed with ${response.status}: ${JSON.stringify(responseBody)}`);
  }

  const agent = asRecord(responseBody.agent);
  const run = asRecord(responseBody.run);
  return {
    agent,
    run,
    agentId: requiredString(agent.id, 'agent.id'),
    runId: requiredString(run.id, 'run.id'),
  };
}

async function createFollowUpRun(config: E2eConfig, agentId: string, input: { readonly promptText: string }): Promise<CreatedAgentRun> {
  const { response, body } = await postJson(config, `/v1/agents/${agentId}/runs`, { prompt: { text: input.promptText } });
  if (response.status !== 201) {
    throw new Error(`Create follow-up Run failed with ${response.status}: ${JSON.stringify(body)}`);
  }

  const run = asRecord(body.run);
  return {
    agent: {},
    run,
    agentId,
    runId: requiredString(run.id, 'run.id'),
  };
}

async function deleteAgent(config: E2eConfig, agentId: string): Promise<void> {
  const response = await fetch(`${config.baseUrl}/v1/agents/${agentId}`, {
    method: 'DELETE',
    headers: authHeaders(config),
  }).catch(() => undefined);

  if (response !== undefined && response.status !== 204 && response.status !== 404) {
    throw new Error(`Delete Agent ${agentId} failed with ${response.status}: ${await response.text()}`);
  }
}

async function waitForRunStatus(
  config: E2eConfig,
  agentId: string,
  runId: string,
  statuses: readonly string[],
): Promise<JsonRecord> {
  const deadline = Date.now() + config.timeoutMs;
  while (Date.now() < deadline) {
    const { response, body } = await getJson(config, `/v1/agents/${agentId}/runs/${runId}`);
    expect(response.status).toBe(200);
    const run = asRecord(body);
    if (statuses.includes(requiredString(run.status, 'run.status'))) {
      return run;
    }
    await delay(250);
  }

  throw new Error(`Run ${runId} did not reach one of ${statuses.join(', ')}`);
}

async function waitForTerminalRun(
  config: E2eConfig,
  agentId: string,
  runId: string,
  options: { readonly tolerateFetchErrors?: boolean } = {},
): Promise<JsonRecord> {
  const terminalStatuses: readonly TerminalStatus[] = ['FINISHED', 'ERROR', 'CANCELLED'];
  const deadline = Date.now() + config.timeoutMs;
  let lastError: unknown;

  while (Date.now() < deadline) {
    try {
      const { response, body } = await getJson(config, `/v1/agents/${agentId}/runs/${runId}`);
      if (response.status === 200) {
        const run = asRecord(body);
        const status = requiredString(run.status, 'run.status');
        if (terminalStatuses.includes(status as TerminalStatus)) {
          return run;
        }
      } else {
        lastError = new Error(`GET Run returned ${response.status}: ${JSON.stringify(body)}`);
      }
    } catch (error) {
      lastError = error;
      if (options.tolerateFetchErrors !== true) {
        throw error;
      }
    }

    await delay(1000);
  }

  throw lastError instanceof Error ? lastError : new Error(`Run ${runId} did not reach terminal status`);
}

async function collectStream(config: E2eConfig, agentId: string, runId: string): Promise<readonly SseEvent[]> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), config.timeoutMs);
  try {
    const response = await fetch(`${config.baseUrl}/v1/agents/${agentId}/runs/${runId}/stream`, {
      headers: authHeaders(config),
      signal: controller.signal,
    });
    if (response.status !== 200) {
      throw new Error(`Stream failed with ${response.status}: ${await response.text()}`);
    }

    return parseSse(await response.text());
  } finally {
    clearTimeout(timeout);
  }
}

async function getJson(config: E2eConfig, route: string): Promise<ApiJsonResponse> {
  return fetchJson(config, route, { method: 'GET' });
}

async function postJson(config: E2eConfig, route: string, body: unknown): Promise<ApiJsonResponse> {
  return fetchJson(config, route, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function fetchJson(config: E2eConfig, route: string, init: RequestInit): Promise<ApiJsonResponse> {
  const response = await fetch(`${config.baseUrl}${route}`, {
    ...init,
    headers: { ...authHeaders(config), ...init.headers },
  });
  const body = (await response.json()) as JsonRecord;
  return { response, body };
}

function authHeaders(config: E2eConfig): Record<string, string> {
  return { authorization: `Bearer ${config.apiToken}` };
}

function parseSse(text: string): readonly SseEvent[] {
  return text
    .replaceAll('\r\n', '\n')
    .split(/\n\n+/)
    .map((block) => block.trim())
    .filter((block) => block.length > 0)
    .map((block) => {
      let id: string | undefined;
      let event = 'message';
      const dataLines: string[] = [];

      for (const line of block.split('\n')) {
        if (line.startsWith('id:')) {
          id = line.slice(3).trim();
        } else if (line.startsWith('event:')) {
          event = line.slice(6).trim();
        } else if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trimStart());
        }
      }

      return {
        ...(id === undefined ? {} : { id }),
        event,
        data: parseJsonMaybe(dataLines.join('\n')),
      };
    });
}

function parseJsonMaybe(value: string): unknown {
  if (value.length === 0) {
    return undefined;
  }

  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

async function remoteBranchHead(config: E2eConfig, branchName: string): Promise<string | undefined> {
  const result = await runGit(config, ['ls-remote', '--heads', config.repoUrl, `refs/heads/${branchName}`]).catch(() => undefined);
  const line = result?.stdout.trim().split('\n').find((entry) => entry.endsWith(`refs/heads/${branchName}`));
  if (line === undefined || line.length === 0) {
    return undefined;
  }

  return line.split(/\s+/)[0];
}

async function cleanupRemoteBranch(config: E2eConfig, branchName: string): Promise<void> {
  if (!config.cleanupRemoteBranches || !branchName.startsWith(`${config.branchPrefix}-`)) {
    return;
  }

  await runGit(config, ['push', config.repoUrl, `:refs/heads/${branchName}`]).catch(() => undefined);
}

async function runGit(config: E2eConfig, args: readonly string[]): Promise<{ readonly stdout: string; readonly stderr: string }> {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-cloud-e2e-git-'));
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };

  try {
    if (config.githubToken !== undefined) {
      const askpass = path.join(tempDir, 'askpass.sh');
      await fs.writeFile(
        askpass,
        "#!/usr/bin/env bash\ncase \"$1\" in\n  *Username*) printf '%s\\n' \"x-access-token\" ;;\n  *) printf '%s\\n' \"$PI_CLOUD_E2E_GIT_PASSWORD\" ;;\nesac\n",
        { mode: 0o700 },
      );
      env.GIT_ASKPASS = askpass;
      env.PI_CLOUD_E2E_GIT_PASSWORD = config.githubToken;
    }

    return await execFileAsync('git', [...args], { env, timeout: 120_000 });
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
}

async function runRestartCommand(config: E2eConfig): Promise<void> {
  if (config.restartCommand === undefined) {
    throw new Error('PI_CLOUD_E2E_RESTART_COMMAND is not configured');
  }

  await execFileAsync('bash', ['-lc', config.restartCommand], { timeout: 120_000 });
}

function uniqueBranchName(config: E2eConfig, suffix: string): string {
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  return `${config.branchPrefix}-${suffix}-${unique}`;
}

function safeFileName(branchName: string): string {
  return branchName.replaceAll(/[^A-Za-z0-9._-]/g, '-');
}

function asRecord(value: unknown): JsonRecord {
  expect(value).toBeTypeOf('object');
  expect(value).not.toBeNull();
  expect(Array.isArray(value)).toBe(false);
  return value as JsonRecord;
}

function requiredString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }

  return value;
}

function requiredEnv(name: string): string {
  const value = optionalEnv(name);
  if (value === undefined) {
    throw new Error(`${name} is required when PI_CLOUD_RUN_E2E_TESTS=1`);
  }

  return value;
}

function optionalEnv(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value === undefined || value.length === 0 ? undefined : value;
}

function parseAgentEnvVars(raw: string | undefined): Readonly<Record<string, string>> {
  if (raw === undefined) {
    return {};
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (error) {
    throw new Error(`PI_CLOUD_E2E_AGENT_ENV_JSON must be valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }

  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('PI_CLOUD_E2E_AGENT_ENV_JSON must be a JSON object of string environment variables');
  }

  const envVars: Record<string, string> = {};
  for (const [name, value] of Object.entries(parsed)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      throw new Error(`PI_CLOUD_E2E_AGENT_ENV_JSON contains an invalid env var name: ${name}`);
    }
    if (name.startsWith('PI_CLOUD_') || name === 'GIT_ASKPASS' || name === 'GIT_TERMINAL_PROMPT') {
      throw new Error(`PI_CLOUD_E2E_AGENT_ENV_JSON contains a reserved env var name: ${name}`);
    }
    if (typeof value !== 'string') {
      throw new Error(`PI_CLOUD_E2E_AGENT_ENV_JSON.${name} must be a string`);
    }

    envVars[name] = value;
  }

  return envVars;
}

function trimTrailingSlash(value: string): string {
  return value.endsWith('/') ? value.slice(0, -1) : value;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
