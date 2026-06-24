import { loadEnvFile } from './config/env-file.js';
import { configForLogging, DEFAULT_CONFIG_VALUES, loadConfig } from './config/index.js';
import { createLogger } from './logging/index.js';
import { startServer } from './server.js';

const bootstrapLogger = createLogger({ level: DEFAULT_CONFIG_VALUES.logLevel });

async function main(): Promise<void> {
  loadEnvFile(process.env.PI_CLOUD_ENV_FILE ?? '.env');
  const config = loadConfig();
  const logger = createLogger({ level: config.logLevel });

  logger.info({ config: configForLogging(config) }, 'starting pi cloud control plane');

  const runningServer = await startServer(config, logger);

  const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
    logger.info({ signal }, 'shutting down pi cloud control plane');
    await runningServer.close();
    logger.info({ signal }, 'pi cloud control plane stopped');
  };

  process.once('SIGINT', (signal) => {
    void shutdown(signal).then(() => process.exit(0));
  });

  process.once('SIGTERM', (signal) => {
    void shutdown(signal).then(() => process.exit(0));
  });
}

main().catch((error: unknown) => {
  bootstrapLogger.fatal({ err: error }, 'failed to start pi cloud control plane');
  process.exit(1);
});
