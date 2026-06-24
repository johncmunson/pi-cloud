import { describe, expect, it } from 'vitest';

import { ConfigError, DEFAULT_CONFIG_VALUES, loadConfig } from '../../src/config/index.js';

function validEnv(overrides: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    PI_CLOUD_API_TOKEN: 'dev-api-token-123',
    PI_CLOUD_ENCRYPTION_KEY: 'x'.repeat(32),
    PI_CLOUD_DATA_DIR: '/tmp/pi-cloud-test',
    ...overrides,
  };
}

describe('loadConfig', () => {
  it('accepts valid PI_CLOUD environment variables', () => {
    const config = loadConfig(
      validEnv({
        NODE_ENV: 'test',
        PI_CLOUD_HOST: '127.0.0.1',
        PI_CLOUD_PORT: '4321',
        PI_CLOUD_DEFAULT_MODEL: 'example-model',
        PI_CLOUD_GITHUB_TOKEN: 'github-token',
        PI_CLOUD_WORKER_IMAGE: 'example-worker:latest',
        PI_CLOUD_CONTAINER_IDLE_TTL_SECONDS: '60',
        PI_CLOUD_RUN_TIMEOUT_SECONDS: '120',
        PI_CLOUD_GIT_AUTHOR_NAME: 'Pi Cloud Bot',
        PI_CLOUD_GIT_AUTHOR_EMAIL: 'pi-cloud@example.com',
        PI_CLOUD_LOG_LEVEL: 'debug',
        PI_CLOUD_ENABLE_THINKING_EVENTS: 'true',
        PI_CLOUD_DEBUG_RAW_PI_EVENTS: 'true',
        PI_CLOUD_RAW_PI_EVENT_MAX_BYTES: '8192',
        PI_CLOUD_DEFAULT_WORKER_CPUS: '1.5',
        PI_CLOUD_DEFAULT_WORKER_MEMORY_BYTES: '268435456',
        PI_CLOUD_DEFAULT_WORKER_PIDS: '256',
        PI_CLOUD_MAX_WORKER_CPUS: '4',
        PI_CLOUD_MAX_WORKER_MEMORY_BYTES: '1073741824',
        PI_CLOUD_MAX_WORKER_PIDS: '2048',
      }),
    );

    expect(config.nodeEnv).toBe('test');
    expect(config.host).toBe('127.0.0.1');
    expect(config.port).toBe(4321);
    expect(config.defaultModel).toBe('example-model');
    expect(config.githubToken).toBe('github-token');
    expect(config.workerImage).toBe('example-worker:latest');
    expect(config.containerIdleTtlSeconds).toBe(60);
    expect(config.runTimeoutSeconds).toBe(120);
    expect(config.gitAuthorName).toBe('Pi Cloud Bot');
    expect(config.gitAuthorEmail).toBe('pi-cloud@example.com');
    expect(config.logLevel).toBe('debug');
    expect(config.exposeThinkingEvents).toBe(true);
    expect(config.debugRawPiEvents).toBe(true);
    expect(config.rawPiEventMaxBytes).toBe(8192);
    expect(config.workerDefaults).toEqual({ cpus: 1.5, memoryBytes: 268_435_456, pids: 256 });
    expect(config.workerMaximums).toEqual({ cpus: 4, memoryBytes: 1_073_741_824, pids: 2_048 });
  });

  it('rejects missing or invalid required values with clear errors', () => {
    expect(() => loadConfig({ PI_CLOUD_ENCRYPTION_KEY: 'short', PI_CLOUD_DATA_DIR: 'relative' })).toThrow(ConfigError);

    try {
      loadConfig({ PI_CLOUD_ENCRYPTION_KEY: 'short', PI_CLOUD_DATA_DIR: 'relative' });
      throw new Error('expected loadConfig to fail');
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      expect((error as ConfigError).issues).toEqual(
        expect.arrayContaining([
          'PI_CLOUD_API_TOKEN is required',
          'PI_CLOUD_ENCRYPTION_KEY must be at least 32 characters',
          'PI_CLOUD_DATA_DIR must be an absolute path',
        ]),
      );
      expect((error as Error).message).toContain('Invalid Pi Cloud configuration');
    }
  });

  it('uses architecture defaults for idle TTL and run timeout', () => {
    const config = loadConfig(validEnv({ PI_CLOUD_CONTAINER_IDLE_TTL_SECONDS: undefined, PI_CLOUD_RUN_TIMEOUT_SECONDS: undefined }));

    expect(config.containerIdleTtlSeconds).toBe(DEFAULT_CONFIG_VALUES.containerIdleTtlSeconds);
    expect(config.containerIdleTtlSeconds).toBe(14_400);
    expect(config.runTimeoutSeconds).toBe(DEFAULT_CONFIG_VALUES.runTimeoutSeconds);
    expect(config.runTimeoutSeconds).toBe(7_200);
  });

  it('rejects invalid optional numeric values', () => {
    expect(() =>
      loadConfig(
        validEnv({
          PI_CLOUD_PORT: '70000',
          PI_CLOUD_CONTAINER_IDLE_TTL_SECONDS: '-1',
          PI_CLOUD_RUN_TIMEOUT_SECONDS: '0',
          PI_CLOUD_DEFAULT_WORKER_CPUS: '0',
          PI_CLOUD_MAX_WORKER_MEMORY_BYTES: '0',
        }),
      ),
    ).toThrow(ConfigError);
  });
});
