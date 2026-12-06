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

    const first = await checkDevBuildUpdateOnce(() => false, {
      runningBuildId: staleRunningId,
      fetchMeta: async () => diskMeta,
      reload,
      notifyPending,
    });
    expect(first).toBe('reloaded');
    expect(reload).toHaveBeenCalledTimes(1);
    expect(store[DEV_RELOADER_LAST_ATTEMPT_KEY]).toBe('0.9.0-2000');

    const second = await checkDevBuildUpdateOnce(() => false, {
      runningBuildId: staleRunningId,
      fetchMeta: async () => diskMeta,
      reload,
      notifyPending,
    });
    expect(second).toBe('suppressed_loop');
    expect(reload).toHaveBeenCalledTimes(1);
    expect(notifyPending).toHaveBeenCalledWith(diskMeta);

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

  it('falls back to manual notification without reloading when storage.local read or write fails', async () => {
    const reload = vi.fn();
    const notifyPending = vi.fn();
    const diskMeta = makeMeta('0.9.0-2000');

    vi.mocked(chrome.storage.local.get).mockRejectedValueOnce(new Error('storage unavailable'));
    const readFail = await checkDevBuildUpdateOnce(() => false, {
      runningBuildId: '0.9.0-1000',
      fetchMeta: async () => diskMeta,
      reload,
      notifyPending,
    });
    expect(readFail).toBe('suppressed_loop');
    expect(reload).not.toHaveBeenCalled();
    expect(notifyPending).toHaveBeenCalledWith(diskMeta);

    vi.mocked(chrome.storage.local.set).mockRejectedValueOnce(new Error('quota exceeded'));
    const writeFail = await checkDevBuildUpdateOnce(() => false, {
      runningBuildId: '0.9.0-1000',
      fetchMeta: async () => diskMeta,
      reload,
      notifyPending,
    });
    expect(writeFail).toBe('suppressed_loop');
    expect(reload).not.toHaveBeenCalled();
    expect(notifyPending).toHaveBeenCalledTimes(2);
  });

  it('defers reload and rolls back the marker if busy becomes true while persisting the guard', async () => {
    const reload = vi.fn();
    const notifyPending = vi.fn();
    const diskMeta = makeMeta('0.9.0-2000');
    let busy = false;

    vi.mocked(chrome.storage.local.set).mockImplementationOnce(async (patch: Record<string, unknown>) => {
      Object.assign(store, patch);
      busy = true;
    });

    const deferred = await checkDevBuildUpdateOnce(() => busy, {
      runningBuildId: '0.9.0-1000',
      fetchMeta: async () => diskMeta,
      reload,
      notifyPending,
    });
    expect(deferred).toBe('deferred_busy');
    expect(reload).not.toHaveBeenCalled();
    expect(notifyPending).toHaveBeenCalledWith(diskMeta);
    expect(store[DEV_RELOADER_LAST_ATTEMPT_KEY]).toBeUndefined();

    // Once idle again, the same buildId can still auto-reload cleanly
    busy = false;
    const reloaded = await checkDevBuildUpdateOnce(() => busy, {
      runningBuildId: '0.9.0-1000',
      fetchMeta: async () => diskMeta,
      reload,
      notifyPending,
    });
    expect(reloaded).toBe('reloaded');
    expect(reload).toHaveBeenCalledTimes(1);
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

  it('retries marker rollback on the next check if remove failed after becoming busy', async () => {
    const reload = vi.fn();
    const notifyPending = vi.fn();
    const diskMeta = makeMeta('0.9.0-4000');
    let busy = false;

    vi.mocked(chrome.storage.local.set).mockImplementationOnce(async (patch: Record<string, unknown>) => {
      Object.assign(store, patch);
      busy = true;
    });
    vi.mocked(chrome.storage.local.remove).mockRejectedValueOnce(new Error('temporary storage error'));

    const deferred = await checkDevBuildUpdateOnce(() => busy, {
      runningBuildId: '0.9.0-1000',
      fetchMeta: async () => diskMeta,
      reload,
      notifyPending,
    });
    expect(deferred).toBe('deferred_busy');
    expect(reload).not.toHaveBeenCalled();
    expect(store[DEV_RELOADER_LAST_ATTEMPT_KEY]).toBe('0.9.0-4000');

    // Storage recovers and worker is idle: rollback succeeds and the un-reloaded build reloads once
    busy = false;
    const reloaded = await checkDevBuildUpdateOnce(() => busy, {
      runningBuildId: '0.9.0-1000',
      fetchMeta: async () => diskMeta,
      reload,
      notifyPending,
    });
    expect(reloaded).toBe('reloaded');
    expect(reload).toHaveBeenCalledTimes(1);
  });
});
