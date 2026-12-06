import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  checkDevBuildUpdateOnce,
  DEV_RELOADER_LAST_ATTEMPT_KEY,
} from '../src/providers/personal-only/dev-reloader';
import type { BuildMeta } from '../src/shared/types';

function makeMeta(buildId: string): BuildMeta {
  return {
    buildId,
    contentHash: 'abc123def456',
    builtAt: '2026-12-06T06:00:00.000Z',
    target: 'main',
    version: '0.9.0',
  };
}

describe('dev-reloader infinite-reload loop guard', () => {
  let store: Record<string, unknown>;

  beforeEach(() => {
    store = {};
    vi.stubGlobal('chrome', {
      storage: {
        local: {
          get: vi.fn(async (key: string) => ({ [key]: store[key] })),
          set: vi.fn(async (patch: Record<string, unknown>) => {
            Object.assign(store, patch);
          }),
          remove: vi.fn(async (key: string) => {
            delete store[key];
          }),
        },
      },
      runtime: {
        getURL: (p: string) => `chrome-extension://test/${p}`,
        reload: vi.fn(),
        sendMessage: vi.fn(async () => ({})),
      },
    });
  });

  it('reloads once on a new buildId and suppresses repeat reloads if runningBuildId stays stale', async () => {
    const reload = vi.fn();
    const notifyPending = vi.fn();
    const staleRunningId = '0.9.0-1000';
    const diskMeta = makeMeta('0.9.0-2000');

    // First detection triggers reload and records the attempted buildId
    const first = await checkDevBuildUpdateOnce(() => false, {
      runningBuildId: staleRunningId,
      fetchMeta: async () => diskMeta,
      reload,
      notifyPending,
    });
    expect(first).toBe('reloaded');
    expect(reload).toHaveBeenCalledTimes(1);
    expect(store[DEV_RELOADER_LAST_ATTEMPT_KEY]).toBe('0.9.0-2000');

    // Second boot with the same stale runningBuildId suppresses reload instead of looping
    const second = await checkDevBuildUpdateOnce(() => false, {
      runningBuildId: staleRunningId,
      fetchMeta: async () => diskMeta,
      reload,
      notifyPending,
    });
    expect(second).toBe('suppressed_loop');
    expect(reload).toHaveBeenCalledTimes(1);
    expect(notifyPending).toHaveBeenCalledWith(diskMeta);

    // When a brand-new buildId arrives later, reload triggers once again
    const newerMeta = makeMeta('0.9.0-3000');
    const third = await checkDevBuildUpdateOnce(() => false, {
      runningBuildId: staleRunningId,
      fetchMeta: async () => newerMeta,
      reload,
      notifyPending,
    });
    expect(third).toBe('reloaded');
    expect(reload).toHaveBeenCalledTimes(2);
    expect(store[DEV_RELOADER_LAST_ATTEMPT_KEY]).toBe('0.9.0-3000');
  });

  it('clears the last-attempt marker once runningBuildId matches build-meta.json', async () => {
    store[DEV_RELOADER_LAST_ATTEMPT_KEY] = '0.9.0-2000';
    const reload = vi.fn();
    const res = await checkDevBuildUpdateOnce(() => false, {
      runningBuildId: '0.9.0-2000',
      fetchMeta: async () => makeMeta('0.9.0-2000'),
      reload,
    });
    expect(res).toBe('matched');
    expect(reload).not.toHaveBeenCalled();
    expect(store[DEV_RELOADER_LAST_ATTEMPT_KEY]).toBeUndefined();
  });
});
