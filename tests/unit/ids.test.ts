import { describe, expect, it } from 'vitest';

import { generateAgentId, generateRunId, isPiCloudId } from '../../src/persistence/index.js';

const URL_SAFE_PATTERN = /^[A-Za-z0-9_-]+$/;

describe('Pi Cloud ID generation', () => {
  it('generates URL-safe Agent IDs with the agent prefix', () => {
    const ids = Array.from({ length: 50 }, () => generateAgentId());

    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) {
      expect(id.startsWith('agent-')).toBe(true);
      expect(URL_SAFE_PATTERN.test(id.slice('agent-'.length))).toBe(true);
      expect(isPiCloudId(id, 'agent')).toBe(true);
      expect(isPiCloudId(id, 'run')).toBe(false);
    }
  });

  it('generates URL-safe Run IDs with the run prefix', () => {
    const ids = Array.from({ length: 50 }, () => generateRunId());

    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) {
      expect(id.startsWith('run-')).toBe(true);
      expect(URL_SAFE_PATTERN.test(id.slice('run-'.length))).toBe(true);
      expect(isPiCloudId(id, 'run')).toBe(true);
      expect(isPiCloudId(id, 'agent')).toBe(false);
    }
  });
});
