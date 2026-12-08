export const DEFAULT_DIST_FOLDER_ID: string;
export const DEFAULT_MAX_RETRIES: number;
export const DEFAULT_BASE_DELAY_MS: number;
export const DEFAULT_MAX_DELAY_MS: number;

export function resolveDistFolderId(env?: Record<string, string | undefined>): string;
export function formatBranchFolderName(rawBranch: unknown): string;
export function detectGitBranch(cwd?: string): string;
export function resolveTargetSubfolderName(
  argv?: string[],
  env?: Record<string, string | undefined>,
  getBranch?: () => string
): string;
export function isRetryableGdriveError(err: unknown): boolean;
export function computeBackoffDelayMs(
  attempt: number,
  options?: {
    baseDelayMs?: number;
    maxDelayMs?: number;
    randomFn?: () => number;
  }
): number;
export function runGdriveWithRetry(
  args: string[],
  options?: {
    maxRetries?: number;
    baseDelayMs?: number;
    maxDelayMs?: number;
    execGdrive?: (args: string[]) => string | Promise<string>;
    sleep?: (ms: number) => Promise<void>;
    randomFn?: () => number;
    log?: (msg: string) => void;
  }
): Promise<string>;
export function detectLocalDriveDistDir(options?: {
  argv?: string[];
  env?: Record<string, string | undefined>;
  distFolderId?: string;
  homeDir?: string;
  fsImpl?: typeof import('node:fs');
}): string | null;
export function loadAllCache(targetCachePath?: string): {
  targets: Record<string, { folders: Record<string, string>; files: Record<string, { id?: string; sha256: string }> }>;
};
export function saveAllCache(
  allCache: {
    targets: Record<string, { folders: Record<string, string>; files: Record<string, { id?: string; sha256: string }> }>;
  },
  targetCachePath?: string
): void;
export function syncToLocalDriveDir(options: {
  distDir?: string;
  localDistDir: string;
  targetSubfolderName: string;
  log?: (msg: string) => void;
}): { mode: 'local'; copiedCount: number; skippedCount: number; targetDir: string };
export function runSyncCli(options?: {
  argv?: string[];
  env?: Record<string, string | undefined>;
  distDir?: string;
  cachePath?: string;
  homeDir?: string;
  fsImpl?: typeof import('node:fs');
  getBranch?: () => string;
  execGdrive?: (args: string[]) => string | Promise<string>;
  sleep?: (ms: number) => Promise<void>;
  randomFn?: () => number;
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  log?: (msg: string) => void;
  warn?: (msg: string) => void;
}): Promise<
  | { mode: 'local'; copiedCount: number; skippedCount: number; targetDir: string }
  | { mode: 'api'; uploadedCount: number; skippedCount: number; unpackedRootId: string }
>;
