import { describe, expect, it } from 'vitest';

import {
  buildExplicitBranchConflictError,
  detectExplicitBranchConflict,
  deterministicBranchSlug,
  deterministicBranchSuffix,
  deterministicCommitMessage,
  sanitizeBranchSlug,
  sanitizeCommitSubject,
  sanitizeModelGeneratedSlug,
  shouldSkipBranchPreparation,
  truncateText,
} from '../../worker-image/lifecycle-extension/index.js';

describe('Pi Cloud lifecycle extension branch naming helpers', () => {
  it('uses deterministic slug fallback and falls back to work for empty or invalid prompts', () => {
    expect(deterministicBranchSlug('Please fix the failing auth redirect tests')).toBe('fix-failing-auth-redirect-tests');
    expect(deterministicBranchSlug('')).toBe('work');
    expect(deterministicBranchSlug('🚀✨')).toBe('work');
    expect(sanitizeBranchSlug('---')).toBe('work');
  });

  it('sanitizes model branch slug output without accepting empty noise', () => {
    expect(sanitizeModelGeneratedSlug('```\npi/Fix Login!!!\n```')).toBe('fix-login');
    expect(sanitizeModelGeneratedSlug('"refs/heads/pi/add-cache-layer"')).toBe('add-cache-layer');
    expect(sanitizeModelGeneratedSlug('✨✨')).toBeUndefined();
  });

  it('uses deterministic branch suffixes from Run IDs with retry suffixes', () => {
    expect(deterministicBranchSuffix('run-abcdef1234567890')).toBe('34567890');
    expect(deterministicBranchSuffix('run-abcdef1234567890', 1)).toBe('345678902');
  });

  it('returns a structured explicit branch conflict instead of silently renaming', () => {
    const conflict = detectExplicitBranchConflict({
      branchName: 'release/work',
      currentBranch: undefined,
      localExists: false,
      remoteExists: true,
    });
    expect(conflict).toEqual({
      code: 'git_branch_conflict',
      phase: 'branch_preparation',
      branchName: 'release/work',
      sources: ['remote'],
    });
    expect(buildExplicitBranchConflictError(conflict!)).toMatchObject({
      code: 'git_branch_conflict',
      phase: 'branch_preparation',
      retryable: false,
    });
  });

  it('does not report a conflict when the requested branch is already checked out', () => {
    expect(
      detectExplicitBranchConflict({
        branchName: 'pi/existing',
        currentBranch: 'pi/existing',
        localExists: true,
        remoteExists: true,
      }),
    ).toBeUndefined();
  });

  it('treats matching branch.json as an idempotent preflight skip', () => {
    expect(shouldSkipBranchPreparation({ runId: 'run-active', branchName: 'pi/work-1234' }, 'run-active')).toBe(true);
    expect(shouldSkipBranchPreparation({ runId: 'run-stale', branchName: 'pi/work-1234' }, 'run-active')).toBe(false);
    expect(shouldSkipBranchPreparation({ runId: 'run-active' }, 'run-active')).toBe(false);
  });
});

describe('Pi Cloud lifecycle extension commit helpers', () => {
  it('sanitizes model commit subjects and falls back deterministically', () => {
    expect(sanitizeCommitSubject('Commit message: "fix login redirect handling"')).toBe('fix login redirect handling');
    expect(sanitizeCommitSubject('')).toBeUndefined();
    expect(deterministicCommitMessage({ runId: 'run-example', promptText: 'please add api retries' })).toBe('Add Api Retries');
  });

  it('truncates from the tail for lifecycle logs', () => {
    const truncated = truncateText('a'.repeat(10) + 'tail', 6);
    expect(truncated.truncated).toBe(true);
    expect(truncated.text.endsWith('aatail')).toBe(true);
  });
});
