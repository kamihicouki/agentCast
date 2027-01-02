/**
 * Paid API Billing & Quota Circuit Breaker (v0.11.4)
 *
 * Prevents runaway paid API requests / billing spikes across Gemini API & OpenAI API:
 * 1. Immediate 429 cooldown lock (0 retries, 60s lock on RPM 429, 15m lock on daily/quota 429).
 * 2. Hard per-job ceiling (default 20 requests/job) so a single job can never loop uncontrollably.
 * 3. Rolling 60-second burst cap (max 10 paid requests / 60s).
 * 4. Persisted daily hard cap (max 80 paid requests / local calendar day).
 */

export const PAID_API_BUDGET_STORAGE_KEY = 'agentcast_paid_api_budget_v1';
export const MAX_PAID_CALLS_PER_JOB = 20;
export const MAX_PAID_CALLS_PER_MINUTE = 10;
export const MAX_PAID_CALLS_PER_DAY = 80;
export const RPM_429_COOLDOWN_MS = 60_000;
export const HARD_QUOTA_COOLDOWN_MS = 15 * 60_000;

export type PaidApiProvider = 'gemini' | 'openai';

interface PersistedBudgetState {
  localDate: string;
  dailyCount: number;
  cooldownUntilMs: number;
  cooldownReason: string;
}

export class PaidApiBudgetError extends Error {
  readonly fatal = true;
  readonly reasonCode: 'cooldown' | 'job_cap' | 'burst_cap' | 'daily_cap';

  constructor(
    reasonCode: 'cooldown' | 'job_cap' | 'burst_cap' | 'daily_cap',
    message: string
  ) {
    super(message);
    this.name = 'PaidApiBudgetError';
    this.reasonCode = reasonCode;
  }
}

function getLocalDateKey(nowMs = Date.now()): string {
  const d = new Date(nowMs);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

let memoryState: PersistedBudgetState = {
  localDate: getLocalDateKey(),
  dailyCount: 0,
  cooldownUntilMs: 0,
  cooldownReason: '',
};
let storageHydrated = false;
let recentCallTimestampsMs: number[] = [];

interface ActiveJobBudget {
  label: string;
  maxCalls: number;
  usedCalls: number;
}
let activeJobBudget: ActiveJobBudget | null = null;

async function hydrateFromStorage(nowMs: number): Promise<void> {
  const today = getLocalDateKey(nowMs);
  if (!storageHydrated) {
    storageHydrated = true;
    try {
      if (typeof chrome !== 'undefined' && chrome.storage?.local) {
        const raw = await chrome.storage.local.get(PAID_API_BUDGET_STORAGE_KEY);
        const saved = raw?.[PAID_API_BUDGET_STORAGE_KEY] as Partial<PersistedBudgetState> | undefined;
        if (saved && typeof saved === 'object') {
          memoryState = {
            localDate: typeof saved.localDate === 'string' ? saved.localDate : today,
            dailyCount: typeof saved.dailyCount === 'number' && saved.dailyCount >= 0 ? saved.dailyCount : 0,
            cooldownUntilMs:
              typeof saved.cooldownUntilMs === 'number' && saved.cooldownUntilMs > 0
                ? saved.cooldownUntilMs
                : 0,
            cooldownReason: typeof saved.cooldownReason === 'string' ? saved.cooldownReason : '',
          };
        }
      }
    } catch {
      // Ignore storage access errors in restricted test contexts
    }
  }

  if (memoryState.localDate !== today) {
    memoryState.localDate = today;
    memoryState.dailyCount = 0;
  }
  if (memoryState.cooldownUntilMs > 0 && memoryState.cooldownUntilMs <= nowMs) {
    memoryState.cooldownUntilMs = 0;
    memoryState.cooldownReason = '';
  }
}

async function persistToStorage(): Promise<void> {
  try {
    if (typeof chrome !== 'undefined' && chrome.storage?.local) {
      await chrome.storage.local.set({
        [PAID_API_BUDGET_STORAGE_KEY]: { ...memoryState },
      });
    }
  } catch {
    // Ignore storage write errors in restricted test contexts
  }
}

export function isHardQuotaOrBilling429(rawBody: string): boolean {
  if (!rawBody) return false;
  return /per[_-]?day|PerDay|GenerateRequestsPerDay|daily|limit:\s*0\b|billing|check your plan|insufficient_quota|exceeded your current quota/i.test(
    rawBody
  );
}

export function parseRetryDelayMs(rawBody: string): number | null {
  if (!rawBody) return null;
  const m = /"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/i.exec(rawBody);
  if (!m) return null;
  const sec = Number(m[1]);
  if (!Number.isFinite(sec) || sec <= 0) return null;
  return Math.min(HARD_QUOTA_COOLDOWN_MS, Math.ceil(sec * 1000));
}

export async function recordPaidApi429(
  provider: PaidApiProvider,
  rawBody = '',
  nowMs = Date.now()
): Promise<void> {
  await hydrateFromStorage(nowMs);
  const hardQuota = isHardQuotaOrBilling429(rawBody);
  const parsedDelay = parseRetryDelayMs(rawBody);
  const lockMs = hardQuota
    ? HARD_QUOTA_COOLDOWN_MS
    : Math.max(RPM_429_COOLDOWN_MS, parsedDelay ?? RPM_429_COOLDOWN_MS);

  const nextUntil = nowMs + lockMs;
  if (nextUntil > memoryState.cooldownUntilMs) {
    memoryState.cooldownUntilMs = nextUntil;
    memoryState.cooldownReason = hardQuota
      ? `${provider.toUpperCase()} API の日次クォータまたは課金上限 (429)`
      : `${provider.toUpperCase()} API のレート制限 (429)`;
    await persistToStorage();
  }
}

export async function acquirePaidApiSlot(
  provider: PaidApiProvider,
  context: string,
  nowMs = Date.now()
): Promise<void> {
  await hydrateFromStorage(nowMs);

  // 1. Active 429 cooldown check
  if (memoryState.cooldownUntilMs > nowMs) {
    const remainSec = Math.max(1, Math.ceil((memoryState.cooldownUntilMs - nowMs) / 1000));
    throw new PaidApiBudgetError(
      'cooldown',
      `[課金・クォータ保護] ${memoryState.cooldownReason || `${provider.toUpperCase()} 429制限`}を検知したため、API連打防止クールダウン中です（残り約${remainSec}秒 / ${context}）。`
    );
  }

  // 2. Per-job request budget check
  if (activeJobBudget) {
    if (activeJobBudget.usedCalls >= activeJobBudget.maxCalls) {
      throw new PaidApiBudgetError(
        'job_cap',
        `[課金保護] 1ジョブあたりの有料APIリクエスト上限（${activeJobBudget.maxCalls}回）に達したため自動停止しました（${activeJobBudget.label} / ${context}）。`
      );
    }
  }

  // 3. Rolling 60-second burst cap
  recentCallTimestampsMs = recentCallTimestampsMs.filter((t) => nowMs - t < 60_000);
  if (recentCallTimestampsMs.length >= MAX_PAID_CALLS_PER_MINUTE) {
    throw new PaidApiBudgetError(
      'burst_cap',
      `[課金保護] 1分間の有料APIリクエスト上限（${MAX_PAID_CALLS_PER_MINUTE}回/分）に達したため、異常連打を自動遮断しました（${context}）。`
    );
  }

  // 4. Daily hard cap
  if (memoryState.dailyCount >= MAX_PAID_CALLS_PER_DAY) {
    throw new PaidApiBudgetError(
      'daily_cap',
      `[課金保護] 本日の有料APIリクエスト保護上限（${MAX_PAID_CALLS_PER_DAY}回/日）に達したため、意図しない課金を防ぐためAPI呼び出しを停止しました（${context}）。`
    );
  }

  // Record slot consumption
  recentCallTimestampsMs.push(nowMs);
  memoryState.dailyCount += 1;
  if (activeJobBudget) {
    activeJobBudget.usedCalls += 1;
  }
  await persistToStorage();
}

export async function withPaidApiJobBudget<T>(
  label: string,
  maxCalls: number,
  fn: () => Promise<T>
): Promise<T> {
  const prev = activeJobBudget;
  activeJobBudget = {
    label,
    maxCalls: Math.max(1, Math.min(MAX_PAID_CALLS_PER_DAY, maxCalls)),
    usedCalls: 0,
  };
  try {
    return await fn();
  } finally {
    activeJobBudget = prev;
  }
}

export function isFatalPaidApiError(err: unknown): boolean {
  if (err instanceof PaidApiBudgetError) return true;
  if (err && typeof err === 'object') {
    const status = (err as { status?: unknown }).status;
    if (status === 401 || status === 402 || status === 403 || status === 429) {
      return true;
    }
  }
  if (err instanceof Error) {
    if (
      /PaidApiBudgetError|\[課金保護\]|\[課金・クォータ保護\]|\(401\)|\(402\)|\(403\)|\(429\)|レート制限|利用上限|insufficient_quota|APIキーが無効/i.test(
        err.message
      )
    ) {
      return true;
    }
  }
  return false;
}

export async function resetPaidApiBudgetForTests(): Promise<void> {
  memoryState = {
    localDate: getLocalDateKey(),
    dailyCount: 0,
    cooldownUntilMs: 0,
    cooldownReason: '',
  };
  storageHydrated = true;
  recentCallTimestampsMs = [];
  activeJobBudget = null;
  await persistToStorage();
}
