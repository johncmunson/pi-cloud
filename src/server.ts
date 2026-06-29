import http from 'node:http';
import type { AddressInfo } from 'node:net';

import type { Express } from 'express';
import type { Logger } from 'pino';

import type { AppConfig } from './config/index.js';
import { createApp } from './http/app.js';
import { createRunProcessorOrchestrator, type RunOrchestrator } from './orchestration/index.js';
import { initializePersistence, type InitializedPersistence } from './persistence/index.js';
import { createDockerWorkerManager, type DockerWorkerManager } from './workers/index.js';

export interface RunningServer {
  readonly app: Express;
  readonly server: http.Server;
  readonly persistence: InitializedPersistence;
  readonly orchestrator: RunOrchestrator;
  readonly workerManager: DockerWorkerManager;
  readonly url: string;
  close: () => Promise<void>;
}

export interface StartServerOptions {
  readonly orchestrator?: RunOrchestrator;
  readonly createOrchestrator?: (context: {
    readonly persistence: InitializedPersistence;
    readonly workerManager: DockerWorkerManager;
  }) => RunOrchestrator;
  readonly workerManager?: DockerWorkerManager;
  readonly reconcileWorkers?: boolean;
  readonly frontendPublicDir?: string;
}

export async function startServer(config: AppConfig, logger: Logger, options: StartServerOptions = {}): Promise<RunningServer> {
  const persistence = initializePersistence({ dataDir: config.dataDir, encryptionKey: config.encryptionKey });
  logger.info(
    {
      databasePath: persistence.databasePath,
      appliedMigrations: persistence.appliedMigrations,
      restartedRunsMarkedErrored: persistence.restartedRunsMarkedErrored,
    },
    'persistence initialized',
  );

  const workerManager = options.workerManager ?? createDockerWorkerManager({ config, repositories: persistence.repositories, logger });
  if (options.reconcileWorkers !== false) {
    try {
      const workerReconciliation = await workerManager.reconcileLabeledContainers();
      logger.info({ workerReconciliation }, 'Docker worker reconciliation completed');
    } catch (error) {
      logger.warn({ err: error }, 'Docker worker reconciliation skipped or failed');
    }
  }

  const orchestrator = options.orchestrator ?? options.createOrchestrator?.({ persistence, workerManager }) ?? createRunProcessorOrchestrator({
    config,
    repositories: persistence.repositories,
    workerManager,
    logger,
  });
  const app = createApp({ config, logger, persistence, orchestrator, workerManager, frontendPublicDir: options.frontendPublicDir });
  const server = http.createServer(app);

  try {
    await listen(server, config.port, config.host);
  } catch (error) {
    orchestrator.close();
    persistence.close();
    throw error;
  }

  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('HTTP server did not expose a TCP address');
  }

  const url = addressToUrl(address);
  logger.info(
    {
      http: {
        host: address.address,
        port: address.port,
      },
      dataDir: config.dataDir,
      url,
    },
    'control plane listening',
  );

  return {
    app,
    server,
    persistence,
    orchestrator,
    workerManager,
    url,
    close: async () => {
      try {
        await close(server);
      } finally {
        orchestrator.close();
        persistence.close();
      }
    },
  };
}

function listen(server: http.Server, port: number, host: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error): void => {
      server.off('listening', onListening);
      reject(error);
    };

    const onListening = (): void => {
      server.off('error', onError);
      resolve();
    };

    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

function close(server: http.Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (error !== undefined) {
        reject(error);
        return;
      }

      resolve();
    });
  });
}

function addressToUrl(address: AddressInfo): string {
  const host = address.address === '0.0.0.0' || address.address === '::' ? '127.0.0.1' : address.address;
  const renderedHost = host.includes(':') ? `[${host}]` : host;
  return `http://${renderedHost}:${address.port}`;
}
