import { describe, expect, it } from 'vitest';
import {
  DEFAULT_DIST_FOLDER_ID,
  formatBranchFolderName,
  resolveDistFolderId,
  resolveTargetSubfolderName,
} from '../scripts/sync-gdrive.mjs';

describe('scripts/sync-gdrive branch & folder resolution', () => {
  it('keeps plain safe branch names verbatim (main, production, hyphenated ASCII)', () => {
    expect(formatBranchFolderName('main')).toBe('main');
    expect(formatBranchFolderName('production')).toBe('production');
    expect(formatBranchFolderName('feat-rams-braun-ui')).toBe('feat-rams-braun-ui');
  });

  it('never collides distinct branches that contain slashes, hyphens, or non-ASCII names', () => {
    const slashBranch = formatBranchFolderName('feature/foo');
    const hyphenBranch = formatBranchFolderName('feature-foo');
    expect(slashBranch).not.toBe(hyphenBranch);
    expect(slashBranch).toMatch(/^feature-foo-[0-9a-f]{8}$/);
    expect(hyphenBranch).toBe('feature-foo');

    // Deterministic across runs
    expect(formatBranchFolderName('feature/foo')).toBe(slashBranch);

    // Distinct nested slash/hyphen combinations stay distinct
    expect(formatBranchFolderName('feat/a/b')).not.toBe(formatBranchFolderName('feat/a-b'));

    // Pure Japanese branch names never fall back to "main" and never collide
    const jpA = formatBranchFolderName('新機能');
    const jpB = formatBranchFolderName('修正ブランチ');
    expect(jpA).not.toBe('main');
    expect(jpA).toMatch(/^branch-[0-9a-f]{8}$/);
    expect(jpA).not.toBe(jpB);

    // Plain branch ending in 8 hex chars also gets hashed so it cannot collide with hashed branches
    const craftedPlain = slashBranch;
    expect(formatBranchFolderName(craftedPlain)).not.toBe(slashBranch);
  });

  it('fails fast when branch detection fails (e.g. detached HEAD) unless --branch or env override is passed', () => {
    expect(() =>
      resolveTargetSubfolderName([], {}, () => {
        throw new Error('Detached HEAD detected');
      })
    ).toThrow(/Detached HEAD/);

    expect(
      resolveTargetSubfolderName(['--branch', 'feat-preview'], {}, () => {
        throw new Error('should not run');
      })
    ).toBe('feat-preview');

    expect(
      resolveTargetSubfolderName([], { AGENTCAST_GDRIVE_TARGET_SUBFOLDER: 'feature/bar' }, () => {
        throw new Error('should not run');
      })
    ).toMatch(/^feature-bar-[0-9a-f]{8}$/);
  });

  it('rejects deprecated AGENTCAST_GDRIVE_FOLDER_ID when AGENTCAST_GDRIVE_DIST_FOLDER_ID is unset', () => {
    expect(resolveDistFolderId({})).toBe(DEFAULT_DIST_FOLDER_ID);
    expect(resolveDistFolderId({ AGENTCAST_GDRIVE_DIST_FOLDER_ID: 'custom123' })).toBe('custom123');
    expect(() =>
      resolveDistFolderId({ AGENTCAST_GDRIVE_FOLDER_ID: 'legacy-root-id' })
    ).toThrow(/AGENTCAST_GDRIVE_DIST_FOLDER_ID/);
  });
});
