import type { Response } from 'express';

export interface ApiErrorPayload {
  readonly code: string;
  readonly message: string;
  readonly phase?: string;
  readonly retryable?: boolean;
}

export class HttpApiError extends Error {
  readonly statusCode: number;
  readonly payload: ApiErrorPayload;

  constructor(statusCode: number, payload: ApiErrorPayload) {
    super(payload.message);
    this.name = 'HttpApiError';
    this.statusCode = statusCode;
    this.payload = payload;
  }
}

export function sendApiError(res: Response, statusCode: number, payload: ApiErrorPayload): void {
  res.status(statusCode).json({ error: cleanApiErrorPayload(payload) });
}

export function cleanApiErrorPayload(payload: ApiErrorPayload): ApiErrorPayload {
  return {
    code: payload.code,
    message: payload.message,
    ...(payload.phase === undefined ? {} : { phase: payload.phase }),
    ...(payload.retryable === undefined ? {} : { retryable: payload.retryable }),
  };
}

export function isHttpApiError(error: unknown): error is HttpApiError {
  return error instanceof HttpApiError;
}

export function validationError(code: string, message: string): HttpApiError {
  return new HttpApiError(400, {
    code,
    message,
    phase: 'validation',
    retryable: false,
  });
}
