import { describe, expect, it } from 'vitest';

import { loadConfig } from '../../src/config/index.js';
import {
  WORKER_CONTAINER_LABELS,
  resolveWorkerResourceLimits,
  workerContainerLabels,
  WorkerResourceLimitValidationError,
} from '../../src/workers/index.js';

function config() {
  return loadConfig({
    PI_CLOUD_API_TOKEN: 'dev-api-token-123',
    PI_CLOUD_ENCRYPTION_KEY: 'x'.repeat(32),
    PI_CLOUD_DATA_DIR: '/tmp/pi-cloud-test',
    PI_CLOUD_DEFAULT_WORKER_CPUS: '2',
    PI_CLOUD_DEFAULT_WORKER_MEMORY_BYTES: String(4 * 1024 * 1024 * 1024),
    PI_CLOUD_DEFAULT_WORKER_PIDS: '1024',
    PI_CLOUD_MAX_WORKER_CPUS: '4',
    PI_CLOUD_MAX_WORKER_MEMORY_BYTES: String(8 * 1024 * 1024 * 1024),
    PI_CLOUD_MAX_WORKER_PIDS: '2048',
    PI_CLOUD_RUN_TIMEOUT_SECONDS: '7200',
    PI_CLOUD_CONTAINER_IDLE_TTL_SECONDS: '14400',
  });
}

describe('worker management helpers', () => {
  it('produces a stable complete Docker label set for Agent-scoped workers', () => {
    expect(workerContainerLabels('agent-example')).toEqual({
      [WORKER_CONTAINER_LABELS.managed]: 'true',
      [WORKER_CONTAINER_LABELS.agentId]: 'agent-example',
      [WORKER_CONTAINER_LABELS.protocol]: '1',
    });
  });

  it('resolves per-Agent worker resource limits against configured defaults and bounds', () => {
    expect(resolveWorkerResourceLimits({ cpus: 1.5, memoryBytes: 512, pids: 64, containerIdleTtlSeconds: 0 }, config())).toEqual({
      cpus: 1.5,
      memoryBytes: 512,
      pids: 64,
      runTimeoutSeconds: 7200,
      containerIdleTtlSeconds: 0,
    });
  });

  it('rejects per-Agent resource limits above global bounds', () => {
    expect(() => resolveWorkerResourceLimits({ cpus: 5 }, config())).toThrow(WorkerResourceLimitValidationError);
    expect(() => resolveWorkerResourceLimits({ memoryBytes: 9 * 1024 * 1024 * 1024 }, config())).toThrow(
      /resourceLimits\.memoryBytes/,
    );
    expect(() => resolveWorkerResourceLimits({ pids: 4096 }, config())).toThrow(/resourceLimits\.pids/);
    expect(() => resolveWorkerResourceLimits({ runTimeoutSeconds: 7201 }, config())).toThrow(/resourceLimits\.runTimeoutSeconds/);
    expect(() => resolveWorkerResourceLimits({ containerIdleTtlSeconds: 14401 }, config())).toThrow(
      /resourceLimits\.containerIdleTtlSeconds/,
    );
  });
});
