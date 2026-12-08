import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_DIST_FOLDER_ID,
  computeBackoffDelayMs,
  detectLocalDriveDistDir,
  formatBranchFolderName,
  isRetryableGdriveError,
  loadAllCache,
  resolveDistFolderId,
  resolveTargetSubfolderName,
  runGdriveWithRetry,
  runSyncCli,
} from '../scripts/sync-gdrive.mjs';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'agentcast-sync-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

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

describe('scripts/sync-gdrive retry & backoff', () => {
  it('identifies 403 rateLimitExceeded, 429, and transient 5xx errors as retryable, while rejecting non-rate-limit 403s', () => {
    expect(isRetryableGdriveError({ stderr: 'googleapi: Error 403: User rate limit exceeded., userRateLimitExceeded' })).toBe(true);
    expect(isRetryableGdriveError({ stderr: 'Error 403: Rate Limit Exceeded (rateLimitExceeded)' })).toBe(true);
    expect(isRetryableGdriveError({ stderr: 'HTTP 429 Too Many Requests' })).toBe(true);
    expect(isRetryableGdriveError({ message: '503 Service Unavailable' })).toBe(true);
    expect(isRetryableGdriveError({ stderr: 'googleapi: Error 403: Insufficient Permission, insufficientFilePermissions' })).toBe(false);
    expect(isRetryableGdriveError({ stderr: 'googleapi: Error 404: File not found' })).toBe(false);
  });

  it('retries on 403 rateLimitExceeded and 429 with exponential backoff until succeeding', async () => {
    const delays: number[] = [];
    let calls = 0;
    const execGdrive = vi.fn(() => {
      calls++;
      if (calls === 1) {
        const err = new Error('command failed') as Error & { stderr?: string };
        err.stderr = 'googleapi: Error 403: Rate limit exceeded, rateLimitExceeded';
        throw err;
      }
      if (calls === 2) {
        const err = new Error('command failed') as Error & { stderr?: string };
        err.stderr = 'HTTP 429 Too Many Requests';
        throw err;
      }
      return '{"id":"file_ok"}';
    });

    const out = await runGdriveWithRetry(['mutate', 'upload', 'a.js'], {
      maxRetries: 4,
      baseDelayMs: 1000,
      maxDelayMs: 10000,
      execGdrive,
      sleep: async (ms) => {
        delays.push(ms);
      },
      randomFn: () => 1,
      log: () => {},
    });

    expect(out).toBe('{"id":"file_ok"}');
    expect(execGdrive).toHaveBeenCalledTimes(3);
    expect(delays).toEqual([1000, 2000]);
  });

  it('does not retry non-retryable errors and caps backoff at maxDelayMs', async () => {
    expect(computeBackoffDelayMs(10, { baseDelayMs: 1500, maxDelayMs: 30000, randomFn: () => 1 })).toBe(30000);

    const execGdrive = vi.fn(() => {
      const err = new Error('forbidden') as Error & { stderr?: string };
      err.stderr = 'Error 403: insufficientFilePermissions';
      throw err;
    });

    await expect(
      runGdriveWithRetry(['mutate', 'upload', 'a.js'], {
        maxRetries: 3,
        execGdrive,
        sleep: async () => {},
        log: () => {},
      })
    ).rejects.toThrow('forbidden');
    expect(execGdrive).toHaveBeenCalledTimes(1);
  });

  it('avoids duplicate upload when a failed upload actually created the file server-side', async () => {
    const work = makeTempDir();
    const distDir = path.join(work, 'dist');
    const cachePath = path.join(work, '.gdrive-sync-cache.json');
    fs.mkdirSync(distDir, { recursive: true });
    fs.writeFileSync(path.join(distDir, 'build-meta.json'), '{"buildId":"1"}');

    let serverHasFile = false;
    const ops: string[] = [];

    const execGdrive = vi.fn((args: string[]) => {
      if (args[0] === 'readonly' && args[1] === 'ls') {
        const folderId = args[2];
        if (folderId === DEFAULT_DIST_FOLDER_ID) {
          return JSON.stringify([{ id: 'folder_main', name: 'main', mimeType: 'application/vnd.google-apps.folder' }]);
        }
        return JSON.stringify(serverHasFile ? [{ id: 'created_despite_503', name: 'build-meta.json' }] : []);
      }
      if (args[0] === 'mutate' && args[1] === 'upload') {
        ops.push('upload');
        // Simulate server created the file before returning 503
        serverHasFile = true;
        const err = new Error('503 Service Unavailable') as Error & { stderr?: string };
        err.stderr = 'Error 503: backendError';
        throw err;
      }
      if (args[0] === 'mutate' && args[1] === 'update') {
        ops.push(`update:${args[2]}`);
        return '{}';
      }
      throw new Error(`Unexpected gdrive args: ${args.join(' ')}`);
    });

    const res = await runSyncCli({
      argv: ['--branch', 'main', '--api'],
      env: {},
      distDir,
      cachePath,
      homeDir: work,
      execGdrive,
      sleep: async () => {},
      log: () => {},
      warn: () => {},
    });

    expect(res).toMatchObject({ mode: 'api', uploadedCount: 1, skippedCount: 0 });
    expect(ops).toEqual(['upload', 'update:created_despite_503']);
    expect(loadAllCache(cachePath).targets[`${DEFAULT_DIST_FOLDER_ID}/main`].files['build-meta.json']?.id).toBe(
      'created_despite_503'
    );
  });
});

describe('scripts/sync-gdrive incremental cache persistence', () => {
  it('persists cache after every uploaded file so resuming after a mid-run failure skips already uploaded files', async () => {
    const work = makeTempDir();
    const distDir = path.join(work, 'dist');
    const cachePath = path.join(work, '.gdrive-sync-cache.json');
    fs.mkdirSync(path.join(distDir, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(distDir, 'assets', 'a.js'), 'console.log("a");');
    fs.writeFileSync(path.join(distDir, 'assets', 'b.js'), 'console.log("b");');
    fs.writeFileSync(path.join(distDir, 'build-meta.json'), '{"buildId":"1"}');

    let failOnceOnB = true;
    const uploadedPaths: string[] = [];

    const execGdrive = vi.fn((args: string[]) => {
      if (args[0] === 'readonly' && args[1] === 'ls') {
        return '[]';
      }
      if (args[0] === 'mutate' && args[1] === 'mkdir') {
        const name = args[2];
        return JSON.stringify({ id: `folder_${name}` });
      }
      if (args[0] === 'mutate' && args[1] === 'upload') {
        const filePath = args[2];
        const base = path.basename(filePath);
        uploadedPaths.push(base);
        if (base === 'b.js' && failOnceOnB) {
          failOnceOnB = false;
          const err = new Error('hard failure on b.js') as Error & { stderr?: string };
          err.stderr = 'Error 400: Bad Request';
          throw err;
        }
        return JSON.stringify({ id: `file_${base}` });
      }
      throw new Error(`Unexpected gdrive args: ${args.join(' ')}`);
    });

    // First run fails on b.js after uploading a.js
    await expect(
      runSyncCli({
        argv: ['--branch', 'main', '--api'],
        env: {},
        distDir,
        cachePath,
        homeDir: work,
        execGdrive,
        sleep: async () => {},
        log: () => {},
        warn: () => {},
      })
    ).rejects.toThrow('hard failure on b.js');

    // Verify a.js and folders were persisted immediately before the failure
    const midCache = loadAllCache(cachePath);
    const targetCache = midCache.targets[`${DEFAULT_DIST_FOLDER_ID}/main`];
    expect(targetCache.folders['']).toBe('folder_main');
    expect(targetCache.folders['assets']).toBe('folder_assets');
    expect(targetCache.files['assets/a.js']?.id).toBe('file_a.js');
    expect(targetCache.files['assets/b.js']).toBeUndefined();

    // Second run resumes cleanly: skips a.js, uploads b.js and build-meta.json (build-meta.json last)
    uploadedPaths.length = 0;
    const result = await runSyncCli({
      argv: ['--branch', 'main', '--api'],
      env: {},
      distDir,
      cachePath,
      homeDir: work,
      execGdrive,
      sleep: async () => {},
      log: () => {},
      warn: () => {},
    });

    expect(result).toMatchObject({ mode: 'api', uploadedCount: 2, skippedCount: 1 });
    expect(uploadedPaths).toEqual(['b.js', 'build-meta.json']);
  });
});

describe('scripts/sync-gdrive local Google Drive mount detection & copy', () => {
  it('detects macOS GoogleDrive-* CloudStorage mount and prefers local copy over API calls', async () => {
    const work = makeTempDir();
    const distDir = path.join(work, 'dist');
    const localDistDir = path.join(
      work,
      'Library',
      'CloudStorage',
      'GoogleDrive-user@example.com',
      'マイドライブ',
      'repo',
      'agentCast',
      'dist'
    );
    fs.mkdirSync(path.join(distDir, 'assets'), { recursive: true });
    fs.mkdirSync(localDistDir, { recursive: true });
    fs.writeFileSync(path.join(distDir, 'assets', 'app.js'), 'console.log("v1");');
    fs.writeFileSync(path.join(distDir, 'build-meta.json'), '{"buildId":"1"}');

    expect(detectLocalDriveDistDir({ argv: [], env: {}, homeDir: work })).toBe(localDistDir);
    expect(detectLocalDriveDistDir({ argv: ['--api'], env: {}, homeDir: work })).toBeNull();
    expect(
      detectLocalDriveDistDir({ argv: [], env: {}, distFolderId: 'custom_id', homeDir: work })
    ).toBeNull();

    const execGdrive = vi.fn(() => {
      throw new Error('gdrive API must not be called when local mount is used');
    });

    const first = await runSyncCli({
      argv: ['--branch', 'main'],
      env: {},
      distDir,
      homeDir: work,
      execGdrive,
      log: () => {},
    });

    expect(first).toEqual({
      mode: 'local',
      copiedCount: 2,
      skippedCount: 0,
      targetDir: path.join(localDistDir, 'main'),
    });
    expect(execGdrive).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(localDistDir, 'main', 'assets', 'app.js'), 'utf8')).toBe(
      'console.log("v1");'
    );

    // Re-running skips unchanged assets but always updates build-meta.json last
    const second = await runSyncCli({
      argv: ['--branch', 'main'],
      env: {},
      distDir,
      homeDir: work,
      execGdrive,
      log: () => {},
    });

    expect(second).toEqual({
      mode: 'local',
      copiedCount: 1,
      skippedCount: 1,
      targetDir: path.join(localDistDir, 'main'),
    });
  });
});
