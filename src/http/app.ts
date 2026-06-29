import path from 'node:path';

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
  readonly frontendPublicDir?: string;
}

export function createApp({ config, logger, persistence, orchestrator, workerManager, frontendPublicDir }: AppDependencies): Express {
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

  if (config.nodeEnv === 'production') {
    registerFrontendRoutes(app, frontendPublicDir ?? defaultFrontendPublicDir());
  }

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

function registerFrontendRoutes(app: Express, frontendPublicDir: string): void {
  const indexHtmlPath = path.join(frontendPublicDir, 'index.html');

  app.use(express.static(frontendPublicDir, { index: false }));
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (!isFrontendFallbackRequest(req)) {
      next();
      return;
    }

    res.sendFile(indexHtmlPath, (error: Error | undefined) => {
      if (error !== undefined) {
        next(error);
      }
    });
  });
}

function isFrontendFallbackRequest(req: Request): boolean {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return false;
  }

  return req.path === '/' || req.path === '/connect' || req.path === '/agents' || req.path.startsWith('/agents/');
}

function defaultFrontendPublicDir(): string {
  return path.resolve(process.cwd(), 'dist', 'public');
}

function isJsonParseError(error: unknown): boolean {
  return (
    error instanceof SyntaxError &&
    typeof (error as { readonly status?: unknown }).status === 'number' &&
    (error as { readonly status?: unknown }).status === 400
  );
}
