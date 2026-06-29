import { describe, expect, it } from 'vitest';
import { ApiClientError, createApiClient, normalizeApiError } from './client';

describe('API client', () => {
  it('sends bearer authorization for protected endpoints', async () => {
    let authorization: string | null = null;
    const fetchImpl: typeof fetch = async (_input, init) => {
      authorization = new Headers(init?.headers).get('authorization');
      return jsonResponse([]);
    };

    await createApiClient({ token: 'dev-token', fetch: fetchImpl }).listAgents();

    expect(authorization).toBe('Bearer dev-token');
  });

  it('does not send bearer authorization for unauthenticated health checks', async () => {
    let authorization: string | null = null;
    const fetchImpl: typeof fetch = async (_input, init) => {
      authorization = new Headers(init?.headers).get('authorization');
      return jsonResponse({ status: 'ok' });
    };

    await createApiClient({ token: 'dev-token', fetch: fetchImpl }).getHealth();

    expect(authorization).toBeNull();
  });

  it('normalizes structured backend errors with HTTP status', async () => {
    const fetchImpl: typeof fetch = async () =>
      jsonResponse(
        {
          code: 'unauthorized',
          message: 'Missing or invalid bearer token',
          phase: 'validation',
          retryable: false,
        },
        401,
      );

    await expectApiError(createApiClient({ token: 'bad-token', fetch: fetchImpl }).listAgents(), {
      code: 'unauthorized',
      message: 'Missing or invalid bearer token',
      phase: 'validation',
      retryable: false,
      status: 401,
    });
  });

  it('normalizes wrapped structured backend errors', () => {
    expect(
      normalizeApiError(
        {
          error: {
            code: 'agent_busy',
            message: 'Agent already has an active Run',
            retryable: true,
          },
        },
        409,
      ),
    ).toEqual({
      code: 'agent_busy',
      message: 'Agent already has an active Run',
      phase: null,
      retryable: true,
      status: 409,
    });
  });

  it('normalizes unstructured network failures', async () => {
    const fetchImpl: typeof fetch = async () => {
      throw new TypeError('fetch failed');
    };

    await expectApiError(createApiClient({ token: 'dev-token', fetch: fetchImpl }).listAgents(), {
      code: 'network_error',
      message: 'fetch failed',
      phase: null,
      retryable: true,
      status: null,
    });
  });
});

async function expectApiError(promise: Promise<unknown>, expected: ApiClientError['normalized']): Promise<void> {
  try {
    await promise;
    throw new Error('Expected API client request to fail');
  } catch (error) {
    expect(error).toBeInstanceOf(ApiClientError);
    expect((error as ApiClientError).normalized).toEqual(expected);
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}
