import { timingSafeEqual } from 'node:crypto';

import type { NextFunction, Request, Response } from 'express';

import { sendApiError } from '../errors.js';

const BEARER_AUTH_PATTERN = /^Bearer\s+(.+)$/i;

export function bearerAuthMiddleware(apiToken: string) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const authorization = req.get('authorization');
    const presentedToken = authorization === undefined ? undefined : BEARER_AUTH_PATTERN.exec(authorization)?.[1];

    if (presentedToken === undefined || !constantTimeEquals(presentedToken, apiToken)) {
      unauthorized(res);
      return;
    }

    next();
  };
}

function unauthorized(res: Response): void {
  res.setHeader('WWW-Authenticate', 'Bearer');
  sendApiError(res, 401, {
    code: 'unauthorized',
    message: 'Missing or invalid bearer token',
    retryable: false,
  });
}

function constantTimeEquals(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);

  if (leftBuffer.length !== rightBuffer.length) {
    return false;
  }

  return timingSafeEqual(leftBuffer, rightBuffer);
}
