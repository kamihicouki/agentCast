import type { BuildMeta } from '../../shared/types';
import type { DevBuildStatus } from '../../shared/messages';

const RUNNING_BUILD_ID =
  typeof __AGENTCAST_BUILD_ID__ !== 'undefined' ? __AGENTCAST_BUILD_ID__ : '';
const RUNNING_VERSION =
  typeof __AGENTCAST_VERSION__ !== 'undefined' ? __AGENTCAST_VERSION__ : '0.0.0';

export const DEV_RELOADER_LAST_ATTEMPT_KEY = 'agentcast_dev_reloader_last_attempt';

let currentBuild: BuildMeta | null = RUNNING_BUILD_ID
  ? {
      buildId: RUNNING_BUILD_ID,
      contentHash: '',
      builtAt: '',
      target: 'main',
      version: RUNNING_VERSION,
    }
  : null;
let pendingBuild: BuildMeta | null = null;
let pollTimer: ReturnType<typeof setInterval> | null = null;

async function fetchDiskBuildMeta(): Promise<BuildMeta | null> {
  try {
    const url = `${chrome.runtime.getURL('build-meta.json')}?t=${Date.now()}`;
    const res = await fetch(url, { cache: 'no-store' });
    if (!res.ok) return null;
    return (await res.json()) as BuildMeta;
  } catch {
    return null;
  }
}

async function readLastAttemptedBuildId(): Promise<string> {
  try {
    const stored = await chrome.storage.local.get(DEV_RELOADER_LAST_ATTEMPT_KEY);
    const value = stored?.[DEV_RELOADER_LAST_ATTEMPT_KEY];
    return typeof value === 'string' ? value : '';
  } catch {
    return '';
  }
}

async function writeLastAttemptedBuildId(buildId: string): Promise<void> {
  try {
    if (!buildId) {
      await chrome.storage.local.remove(DEV_RELOADER_LAST_ATTEMPT_KEY);
    } else {
      await chrome.storage.local.set({ [DEV_RELOADER_LAST_ATTEMPT_KEY]: buildId });
    }
  } catch {
    // Ignore storage failures in dev reloader
  }
}

export function getDevBuildStatus(): DevBuildStatus {
  return {
    currentBuild,
    pendingBuild,
  };
}

/**
 * Checks build-meta.json once against the compile-time build ID and reloads at most once per target buildId.
 * Prevents infinite reload loops if build-meta.json and background.js are momentarily out of sync on Drive.
 */
export async function checkDevBuildUpdateOnce(
  isBusyFn: () => boolean,
  deps?: {
    runningBuildId?: string;
    fetchMeta?: () => Promise<BuildMeta | null>;
    reload?: () => void;
    notifyPending?: (pending: BuildMeta) => void;
  }
): Promise<'matched' | 'reloaded' | 'deferred_busy' | 'suppressed_loop' | 'noop'> {
  const runningId = deps?.runningBuildId ?? RUNNING_BUILD_ID;
  const latest = await (deps?.fetchMeta ?? fetchDiskBuildMeta)();
  if (!latest?.buildId) return 'noop';

  if (!runningId) {
    if (!currentBuild) {
      currentBuild = latest;
      return 'matched';
    }
  } else if (latest.buildId === runningId) {
    currentBuild = latest;
    pendingBuild = null;
    await writeLastAttemptedBuildId('');
    return 'matched';
  }

  const activeId = runningId || currentBuild?.buildId;
  if (!activeId || latest.buildId === activeId) {
    return 'noop';
  }

  pendingBuild = latest;
  const notify =
    deps?.notifyPending ??
    ((pending: BuildMeta) => {
      chrome.runtime
        .sendMessage({
          type: 'DEV_BUILD_UPDATE_AVAILABLE',
          pendingBuild: pending,
        })
        .catch(() => {});
    });

  // Guard against infinite reload loops when background.js lags behind build-meta.json on Drive sync.
  const lastAttempted = await readLastAttemptedBuildId();
  if (lastAttempted === latest.buildId) {
    console.warn(
      `[agentCast dev-reloader] Reload for ${latest.buildId} already attempted while running ${activeId}. Suppressing repeat reload to prevent loop.`
    );
    notify(latest);
    return 'suppressed_loop';
  }

  if (!isBusyFn()) {
    await writeLastAttemptedBuildId(latest.buildId);
    console.log(
      `[agentCast dev-reloader] New build detected (${activeId} -> ${latest.buildId}). Reloading extension...`
    );
    (deps?.reload ?? (() => chrome.runtime.reload()))();
    return 'reloaded';
  }

  notify(latest);
  return 'deferred_busy';
}

/**
 * Watches build-meta.json on local disk (updated via Google Drive sync, git pull, or pnpm dev).
 * Compares against compile-time __AGENTCAST_BUILD_ID__ so even if the Service Worker slept during
 * a Drive sync, waking up immediately detects the newer disk build and triggers chrome.runtime.reload().
 */
export function startDevAutoReloader(isBusyFn: () => boolean): void {
  if (!__DEV_AUTO_RELOAD__) return;
  if (pollTimer) return;

  // Check immediately on SW wakeup, then every 3.5 seconds while awake
  void checkDevBuildUpdateOnce(isBusyFn);
  pollTimer = setInterval(() => {
    void checkDevBuildUpdateOnce(isBusyFn);
  }, 3500);
}
