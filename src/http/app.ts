import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import type { Logger } from 'pino';

import type { AppConfig } from '../config/index.js';
import { createStubRunOrchestrator, type RunOrchestrator } from '../orchestration/index.js';
import type { InitializedPersistence } from '../persistence/index.js';
import type { DockerWorkerManager } from '../workers/index.js';
import { isHttpApiError, sendApiError } from './errors.js';
import { bearerAuthMiddleware } from './middleware/auth.js';
import { requestLoggingMiddleware } from './middleware/request-logging.js';
import { createAgentRouter } from './routes/agents.js';
import { registerHealthRoutes } from './routes/health.js';

export interface AppDependencies {
  readonly config: AppConfig;
  readonly logger: Logger;
  readonly persistence: InitializedPersistence;
  readonly orchestrator?: RunOrchestrator;
  readonly workerManager?: DockerWorkerManager;
}

export function createApp({ config, logger, persistence, orchestrator, workerManager }: AppDependencies): Express {
  const app = express();
  const runOrchestrator = orchestrator ?? createStubRunOrchestrator({ repositories: persistence.repositories, logger });

  app.disable('x-powered-by');
  app.use(requestLoggingMiddleware(logger));

  registerHealthRoutes(app);

  app.use('/v1', bearerAuthMiddleware(config.apiToken), express.json({ limit: '1mb' }), createAgentRouter({
    config,
    persistence,
    orchestrator: runOrchestrator,
    workerManager,
  }));

  app.use((req: Request, res: Response) => {
    req.log.warn(
      {
        http: {
          method: req.method,
          path: req.originalUrl,
          statusCode: 404,
        },
      },
      'route not found',
    );

    sendApiError(res, 404, {
      code: 'not_found',
      message: 'Route not found',
      retryable: false,
    });
  });

  app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) {
      next(err);
      return;
    }

    if (isHttpApiError(err)) {
      sendApiError(res, err.statusCode, err.payload);
      return;
    }

    if (isJsonParseError(err)) {
      sendApiError(res, 400, {
        code: 'invalid_json',
        message: 'Request body must be valid JSON',
        phase: 'validation',
        retryable: false,
      });
      return;
    }

    req.log.error({ err }, 'request failed');
    sendApiError(res, 500, {
      code: 'internal_error',
      message: 'Internal server error',
      retryable: false,
    });
  });

  return app;
}

function isJsonParseError(error: unknown): boolean {
  return (
    error instanceof SyntaxError &&
    typeof (error as { readonly status?: unknown }).status === 'number' &&
    (error as { readonly status?: unknown }).status === 400
  );
}
