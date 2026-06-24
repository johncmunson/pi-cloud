import { randomUUID } from 'node:crypto';

import type { NextFunction, Request, Response } from 'express';
import type { Logger } from 'pino';

const REQUEST_ID_HEADER = 'x-request-id';
const AGENT_ID_HEADER = 'x-pi-cloud-agent-id';
const RUN_ID_HEADER = 'x-pi-cloud-run-id';

export function requestLoggingMiddleware(logger: Logger) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const requestId = normalizeHeader(req.get(REQUEST_ID_HEADER)) ?? randomUUID();
    const correlation = extractCorrelation(req);

    req.id = requestId;
    req.log = logger.child({ requestId, ...correlation });
    res.setHeader(REQUEST_ID_HEADER, requestId);

    const startedAt = process.hrtime.bigint();
    req.log.info(
      {
        http: {
          method: req.method,
          path: req.originalUrl,
          userAgent: req.get('user-agent'),
        },
      },
      'request started',
    );

    res.on('finish', () => {
      const durationMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
      req.log.info(
        {
          http: {
            method: req.method,
            path: req.originalUrl,
            statusCode: res.statusCode,
            durationMs: Math.round(durationMs * 100) / 100,
          },
        },
        'request completed',
      );
    });

    next();
  };
}

function extractCorrelation(req: Request): { readonly agentId?: string; readonly runId?: string } {
  return {
    agentId: normalizeHeader(req.get(AGENT_ID_HEADER)) ?? matchPathSegment(req.originalUrl, 'agents'),
    runId: normalizeHeader(req.get(RUN_ID_HEADER)) ?? matchPathSegment(req.originalUrl, 'runs'),
  };
}

function normalizeHeader(value: string | undefined): string | undefined {
  const normalized = value?.trim();
  return normalized && normalized.length > 0 ? normalized : undefined;
}

function matchPathSegment(path: string, segment: 'agents' | 'runs'): string | undefined {
  const match = new RegExp(`/${segment}/([^/?#]+)`).exec(path);
  return match?.[1];
}
