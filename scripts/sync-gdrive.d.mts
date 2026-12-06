export const DEFAULT_DIST_FOLDER_ID: string;
export function resolveDistFolderId(env?: Record<string, string | undefined>): string;
export function formatBranchFolderName(rawBranch: unknown): string;
export function detectGitBranch(cwd?: string): string;
export function resolveTargetSubfolderName(
  argv?: string[],
  env?: Record<string, string | undefined>,
  getBranch?: () => string
): string;
export function runSyncCli(): void;
