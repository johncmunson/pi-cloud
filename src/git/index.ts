export interface ParsedGitHubRepoUrl {
  readonly owner: string;
  readonly repo: string;
  readonly repoWithOwner: string;
  readonly normalizedUrl: string;
  readonly cloneUrl: string;
}

export type GitAuthTokenSource = 'agent' | 'server' | 'none';

export interface GitAuthEnvironment {
  readonly env: Readonly<Record<string, string>>;
  readonly redactedEnv: Readonly<Record<string, string>>;
  readonly tokenSource: GitAuthTokenSource;
  redact(input: string): string;
}

export interface BuildGitAuthEnvironmentOptions {
  readonly agentEnvVars?: Readonly<Record<string, string>>;
  readonly serverGithubToken?: string;
  readonly askPassPath: string;
}

export class GitHubRepoUrlParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GitHubRepoUrlParseError';
  }
}

const GITHUB_OWNER_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const GITHUB_REPO_PATTERN = /^[A-Za-z0-9._-]+$/;
const REDACTED_SECRET = '[REDACTED]';

export function parseGitHubRepoUrl(value: string): ParsedGitHubRepoUrl {
  const trimmed = value.trim();
  let parsed: URL;

  try {
    parsed = new URL(trimmed);
  } catch {
    throw new GitHubRepoUrlParseError('Repository URL must be a valid URL');
  }

  const pathSegments = parsed.pathname.split('/').filter((segment) => segment.length > 0);
  if (
    parsed.protocol !== 'https:' ||
    parsed.hostname.toLowerCase() !== 'github.com' ||
    parsed.username.length > 0 ||
    parsed.password.length > 0 ||
    parsed.port.length > 0 ||
    parsed.search.length > 0 ||
    parsed.hash.length > 0 ||
    pathSegments.length !== 2
  ) {
    throw new GitHubRepoUrlParseError('Repository URL must be a GitHub HTTPS repository URL without userinfo');
  }

  const [ownerSegment, repoSegment] = pathSegments;
  if (ownerSegment === undefined || repoSegment === undefined || ownerSegment.includes('%') || repoSegment.includes('%')) {
    throw new GitHubRepoUrlParseError('Repository URL owner and repo must not be percent-encoded');
  }

  const repo = repoSegment.endsWith('.git') ? repoSegment.slice(0, -4) : repoSegment;
  if (!GITHUB_OWNER_PATTERN.test(ownerSegment)) {
    throw new GitHubRepoUrlParseError('Repository URL owner is not a valid GitHub owner name');
  }

  if (!GITHUB_REPO_PATTERN.test(repo) || repo === '.' || repo === '..' || repo.length === 0) {
    throw new GitHubRepoUrlParseError('Repository URL repo is not a valid GitHub repository name');
  }

  const normalizedUrl = `https://github.com/${ownerSegment}/${repo}`;
  return {
    owner: ownerSegment,
    repo,
    repoWithOwner: `${ownerSegment}/${repo}`,
    normalizedUrl,
    cloneUrl: normalizedUrl,
  };
}

export function buildGitAuthEnvironment(options: BuildGitAuthEnvironmentOptions): GitAuthEnvironment {
  const agentToken = normalizeOptionalSecret(options.agentEnvVars?.GITHUB_TOKEN);
  const serverToken = normalizeOptionalSecret(options.serverGithubToken);
  const selectedToken = agentToken ?? serverToken;
  const tokenSource: GitAuthTokenSource = agentToken !== undefined ? 'agent' : serverToken !== undefined ? 'server' : 'none';

  const env: Record<string, string> = {
    GIT_ASKPASS: options.askPassPath,
    GIT_TERMINAL_PROMPT: '0',
  };

  if (selectedToken !== undefined) {
    env.PI_CLOUD_GITHUB_TOKEN = selectedToken;
    env.GITHUB_ACTOR = 'x-access-token';
  }

  const redactedEnv = Object.fromEntries(
    Object.entries(env).map(([name, envValue]) => [name, name === 'PI_CLOUD_GITHUB_TOKEN' ? REDACTED_SECRET : envValue]),
  );
  const redactor = createSecretRedactor([agentToken, serverToken]);

  return {
    env,
    redactedEnv,
    tokenSource,
    redact: redactor,
  };
}

export function createSecretRedactor(secrets: readonly (string | undefined)[]): (input: string) => string {
  const uniqueSecrets = Array.from(new Set(secrets.filter(isRedactableSecret))).sort((left, right) => right.length - left.length);

  return (input: string): string => {
    let redacted = input;
    for (const secret of uniqueSecrets) {
      redacted = redacted.replaceAll(secret, REDACTED_SECRET);
    }

    return redacted;
  };
}

function normalizeOptionalSecret(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }

  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

function isRedactableSecret(value: string | undefined): value is string {
  return value !== undefined && value.length >= 4;
}
