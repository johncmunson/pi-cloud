import type { components } from './openapi';

export type HealthResponse = components['schemas']['HealthResponse'];
export type Agent = components['schemas']['Agent'];
export type Run = components['schemas']['Run'];
export type RunSummary = components['schemas']['RunSummary'];
export type CreateAgentRequest = components['schemas']['CreateAgentRequest'];
export type CreateAgentResponse = components['schemas']['CreateAgentResponse'];
export type CreateRunRequest = components['schemas']['CreateRunRequest'];
export type CreateRunResponse = components['schemas']['CreateRunResponse'];
export type CancelRunResponse = components['schemas']['CancelRunResponse'];

export interface NormalizedApiError {
  readonly code: string;
  readonly message: string;
  readonly phase: string | null;
  readonly retryable: boolean | null;
  readonly status: number | null;
}

export class ApiClientError extends Error {
  readonly normalized: NormalizedApiError;

  constructor(error: NormalizedApiError, options?: ErrorOptions) {
    super(error.message, options);
    this.name = 'ApiClientError';
    this.normalized = error;
  }
}

export interface ApiClientOptions {
  readonly baseUrl?: string;
  readonly token?: string | null;
  readonly fetch?: typeof fetch;
}

interface RequestOptions {
  readonly method?: string;
  readonly body?: unknown;
  readonly token?: string | null;
  readonly headers?: HeadersInit;
  readonly signal?: AbortSignal;
}

const DEFAULT_HEADERS = {
  Accept: 'application/json',
};

export function createApiClient(options: ApiClientOptions = {}) {
  return new ApiClient(options);
}

export function normalizeApiError(input: unknown, status: number | null = null): NormalizedApiError {
  const candidate = getErrorCandidate(input);

  if (candidate !== undefined) {
    return {
      code: stringField(candidate, 'code') ?? defaultCodeForStatus(status),
      message: stringField(candidate, 'message') ?? defaultMessageForStatus(status),
      phase: stringField(candidate, 'phase') ?? null,
      retryable: booleanField(candidate, 'retryable') ?? defaultRetryableForStatus(status),
      status,
    };
  }

  if (input instanceof Error) {
    return {
      code: 'network_error',
      message: input.message || 'Network request failed',
      phase: null,
      retryable: true,
      status,
    };
  }

  if (typeof input === 'string' && input.trim().length > 0) {
    return {
      code: defaultCodeForStatus(status),
      message: input,
      phase: null,
      retryable: defaultRetryableForStatus(status),
      status,
    };
  }

  return {
    code: defaultCodeForStatus(status),
    message: defaultMessageForStatus(status),
    phase: null,
    retryable: defaultRetryableForStatus(status),
    status,
  };
}

export function isApiClientError(error: unknown): error is ApiClientError {
  return error instanceof ApiClientError;
}

export class ApiClient {
  private readonly baseUrl: string;
  private readonly token: string | null;
  private readonly fetchImpl: typeof fetch;

  constructor(options: ApiClientOptions = {}) {
    this.baseUrl = options.baseUrl ?? '';
    this.token = options.token ?? null;
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  }

  getHealth(signal?: AbortSignal): Promise<HealthResponse> {
    return this.request<HealthResponse>('/healthz', { signal });
  }

  listAgents(signal?: AbortSignal): Promise<Agent[]> {
    return this.request<Agent[]>('/v1/agents', { signal, token: this.token });
  }

  createAgent(body: CreateAgentRequest, signal?: AbortSignal): Promise<CreateAgentResponse> {
    return this.request<CreateAgentResponse>('/v1/agents', { method: 'POST', body, signal, token: this.token });
  }

  getAgent(agentId: string, signal?: AbortSignal): Promise<Agent> {
    return this.request<Agent>(`/v1/agents/${encodeURIComponent(agentId)}`, { signal, token: this.token });
  }

  deleteAgent(agentId: string, signal?: AbortSignal): Promise<void> {
    return this.request<void>(`/v1/agents/${encodeURIComponent(agentId)}`, { method: 'DELETE', signal, token: this.token });
  }

  listRuns(agentId: string, signal?: AbortSignal): Promise<RunSummary[]> {
    return this.request<RunSummary[]>(`/v1/agents/${encodeURIComponent(agentId)}/runs`, { signal, token: this.token });
  }

  createRun(agentId: string, body: CreateRunRequest, signal?: AbortSignal): Promise<CreateRunResponse> {
    return this.request<CreateRunResponse>(`/v1/agents/${encodeURIComponent(agentId)}/runs`, {
      method: 'POST',
      body,
      signal,
      token: this.token,
    });
  }

  getRun(agentId: string, runId: string, signal?: AbortSignal): Promise<Run> {
    return this.request<Run>(`/v1/agents/${encodeURIComponent(agentId)}/runs/${encodeURIComponent(runId)}`, {
      signal,
      token: this.token,
    });
  }

  getRunStreamResponse(agentId: string, runId: string, lastEventId?: string, signal?: AbortSignal): Promise<Response> {
    return this.rawRequest(`/v1/agents/${encodeURIComponent(agentId)}/runs/${encodeURIComponent(runId)}/stream`, {
      signal,
      token: this.token,
      headers: lastEventId === undefined ? undefined : { 'Last-Event-ID': lastEventId },
    });
  }

  cancelRun(agentId: string, runId: string, signal?: AbortSignal): Promise<CancelRunResponse> {
    return this.request<CancelRunResponse>(
      `/v1/agents/${encodeURIComponent(agentId)}/runs/${encodeURIComponent(runId)}/cancel`,
      { method: 'POST', signal, token: this.token },
    );
  }

  private async request<T>(path: string, options: RequestOptions = {}): Promise<T> {
    const response = await this.rawRequest(path, options);

    if (response.status === 204) {
      return undefined as T;
    }

    return (await parseJsonResponse(response)) as T;
  }

  private async rawRequest(path: string, options: RequestOptions = {}): Promise<Response> {
    const headers = new Headers({ ...DEFAULT_HEADERS, ...options.headers });

    if (options.body !== undefined) {
      headers.set('Content-Type', 'application/json');
    }

    if (options.token !== undefined && options.token !== null && options.token.trim().length > 0) {
      headers.set('Authorization', `Bearer ${options.token}`);
    }

    let response: Response;
    try {
      response = await this.fetchImpl(this.url(path), {
        method: options.method ?? 'GET',
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        signal: options.signal,
      });
    } catch (error) {
      throw new ApiClientError(normalizeApiError(error), { cause: error });
    }

    if (!response.ok) {
      const errorBody = await parseErrorBody(response);
      throw new ApiClientError(normalizeApiError(errorBody, response.status));
    }

    return response;
  }

  private url(path: string): string {
    if (this.baseUrl.length === 0) {
      return path;
    }

    return new URL(path, this.baseUrl).toString();
  }
}

async function parseJsonResponse(response: Response): Promise<unknown> {
  const text = await response.text();
  if (text.trim().length === 0) {
    return undefined;
  }

  return JSON.parse(text) as unknown;
}

async function parseErrorBody(response: Response): Promise<unknown> {
  const text = await response.text();
  if (text.trim().length === 0) {
    return undefined;
  }

  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function getErrorCandidate(input: unknown): Record<string, unknown> | undefined {
  if (!isRecord(input)) {
    return undefined;
  }

  if (typeof input.code === 'string' || typeof input.message === 'string') {
    return input;
  }

  if (isRecord(input.error) && (typeof input.error.code === 'string' || typeof input.error.message === 'string')) {
    return input.error;
  }

  return undefined;
}

function isRecord(input: unknown): input is Record<string, unknown> {
  return typeof input === 'object' && input !== null && !Array.isArray(input);
}

function stringField(input: Record<string, unknown>, key: string): string | undefined {
  const value = input[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function booleanField(input: Record<string, unknown>, key: string): boolean | undefined {
  const value = input[key];
  return typeof value === 'boolean' ? value : undefined;
}

function defaultCodeForStatus(status: number | null): string {
  return status === null ? 'network_error' : 'http_error';
}

function defaultMessageForStatus(status: number | null): string {
  return status === null ? 'Network request failed' : `Request failed with HTTP ${status}`;
}

function defaultRetryableForStatus(status: number | null): boolean {
  return status === null || status >= 500 || status === 408 || status === 429;
}
