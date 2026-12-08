import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const defaultDistDir = path.resolve(rootDir, 'dist/chrome-mv3');
const defaultCachePath = path.resolve(rootDir, '.gdrive-sync-cache.json');

export const DEFAULT_DIST_FOLDER_ID = '1aceEe4Evu3pJ1j-647l0d1PtaEGkJF9Y';
export const DEFAULT_MAX_RETRIES = 5;
export const DEFAULT_BASE_DELAY_MS = 1500;
export const DEFAULT_MAX_DELAY_MS = 30000;

export function resolveDistFolderId(env = process.env) {
  if (env.AGENTCAST_GDRIVE_DIST_FOLDER_ID) {
    return env.AGENTCAST_GDRIVE_DIST_FOLDER_ID.trim();
  }
  if (env.AGENTCAST_GDRIVE_FOLDER_ID) {
    throw new Error(
      'AGENTCAST_GDRIVE_FOLDER_ID is deprecated because Drive sync now targets repo/agentCast/dist/<branch>. Set AGENTCAST_GDRIVE_DIST_FOLDER_ID instead (or unset AGENTCAST_GDRIVE_FOLDER_ID to use the default repo/agentCast/dist folder).'
    );
  }
  return DEFAULT_DIST_FOLDER_ID;
}

/**
 * Maps a raw git branch or target name to a collision-free Drive subfolder name:
 * - Plain ASCII names matching `^[A-Za-z0-9._-]+$` (excluding `.` / `..`, leading/trailing `-`,
 *   or a `-[0-9a-f]{8}` hash suffix) are kept verbatim (e.g. `main`, `production`, `feat-ui`).
 * - Any other branch name (e.g. `feature/foo` with slashes, spaces, or non-ASCII like `新機能`)
 *   is normalized to `<slug>-<8-char sha256>` (e.g. `feature-foo-3b9c1a2e`, `branch-9a8f12c4`),
 *   guaranteeing two distinct branch names never collide onto the same Drive folder.
 */
export function formatBranchFolderName(rawBranch) {
  const raw = String(rawBranch ?? '').trim();
  if (!raw) {
    throw new Error('Branch or target folder name cannot be empty.');
  }

  const isPlainSafe =
    /^[A-Za-z0-9._-]+$/.test(raw) &&
    raw !== '.' &&
    raw !== '..' &&
    !raw.startsWith('-') &&
    !raw.endsWith('-') &&
    !/-[0-9a-f]{8}$/i.test(raw);

  if (isPlainSafe) {
    return raw;
  }

  const slug =
    raw
      .replace(/[\\/\s]+/g, '-')
      .replace(/[^A-Za-z0-9._-]/g, '-')
      .replace(/-+/g, '-')
      .replace(/^[.-]+|[.-]+$/g, '') || 'branch';

  const shortHash = crypto.createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 8);
  return `${slug}-${shortHash}`;
}

export function detectGitBranch(cwd = rootDir) {
  let branch = '';
  try {
    branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd,
      encoding: 'utf8',
    }).trim();
  } catch (err) {
    throw new Error(
      `Failed to detect current Git branch (${err instanceof Error ? err.message : String(err)}). Pass --branch <name> or set AGENTCAST_GDRIVE_TARGET_SUBFOLDER explicitly.`
    );
  }
  if (!branch || branch === 'HEAD') {
    throw new Error(
      'Detached HEAD detected; pass --branch <name> or set AGENTCAST_GDRIVE_TARGET_SUBFOLDER explicitly to avoid overwriting another branch folder.'
    );
  }
  return branch;
}

export function resolveTargetSubfolderName(
  argv = process.argv.slice(2),
  env = process.env,
  getBranch = () => detectGitBranch(rootDir)
) {
  const branchFlagIdx = argv.indexOf('--branch');
  if (branchFlagIdx !== -1) {
    const explicit = argv[branchFlagIdx + 1];
    if (!explicit || explicit.startsWith('--')) {
      throw new Error('Missing value after --branch <name>.');
    }
    return formatBranchFolderName(explicit);
  }
  if (env.AGENTCAST_GDRIVE_TARGET_SUBFOLDER) {
    return formatBranchFolderName(env.AGENTCAST_GDRIVE_TARGET_SUBFOLDER);
  }
  return formatBranchFolderName(getBranch());
}

function extractErrorText(err) {
  if (!err) return '';
  if (typeof err === 'string') return err;
  const parts = [];
  if (typeof err.message === 'string') parts.push(err.message);
  if (err.stderr !== undefined && err.stderr !== null) {
    parts.push(Buffer.isBuffer(err.stderr) ? err.stderr.toString('utf8') : String(err.stderr));
  }
  if (err.stdout !== undefined && err.stdout !== null) {
    parts.push(Buffer.isBuffer(err.stdout) ? err.stdout.toString('utf8') : String(err.stdout));
  }
  return parts.join('\n');
}

/**
 * Returns true for transient Google Drive API errors that should be retried with backoff:
 * - HTTP 429 / Too Many Requests
 * - HTTP 403 rate limit / quota exceeded errors (excludes plain 403 permission/auth errors)
 * - Transient 5xx / backend / internal server errors
 */
export function isRetryableGdriveError(err) {
  const text = extractErrorText(err);
  if (!text) return false;

  if (/\b429\b/i.test(text) || /too\s+many\s+requests/i.test(text)) {
    return true;
  }

  if (
    /(rateLimitExceeded|userRateLimitExceeded|sharingRateLimitExceeded|dailyLimitExceeded|rate\s*limit\s*exceeded|quota\s*exceeded)/i.test(
      text
    )
  ) {
    return true;
  }

  if (
    /(backendError|internalError|\b50[0234]\b|service\s+unavailable|bad\s+gateway|gateway\s+timeout)/i.test(
      text
    )
  ) {
    return true;
  }

  return false;
}

export function computeBackoffDelayMs(
  attempt,
  {
    baseDelayMs = DEFAULT_BASE_DELAY_MS,
    maxDelayMs = DEFAULT_MAX_DELAY_MS,
    randomFn = Math.random,
  } = {}
) {
  const safeAttempt = Math.max(0, Number.isFinite(attempt) ? attempt : 0);
  const exp = Math.min(maxDelayMs, baseDelayMs * 2 ** safeAttempt);
  const jitterFactor = 0.5 + Math.min(1, Math.max(0, randomFn())) * 0.5;
  return Math.min(maxDelayMs, Math.max(1, Math.round(exp * jitterFactor)));
}

function defaultExecGdrive(args) {
  return execFileSync('gdrive', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function resolveNonNegativeInt(raw, fallback) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const parsed = Number.parseInt(String(raw), 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

export async function runGdriveWithRetry(
  args,
  {
    maxRetries = DEFAULT_MAX_RETRIES,
    baseDelayMs = DEFAULT_BASE_DELAY_MS,
    maxDelayMs = DEFAULT_MAX_DELAY_MS,
    execGdrive = defaultExecGdrive,
    sleep = defaultSleep,
    randomFn = Math.random,
    log = console.warn,
  } = {}
) {
  let attempt = 0;
  while (true) {
    try {
      const out = await execGdrive(args);
      return String(out ?? '').trim();
    } catch (err) {
      if (attempt >= maxRetries || !isRetryableGdriveError(err)) {
        throw err;
      }
      const delayMs = computeBackoffDelayMs(attempt, { baseDelayMs, maxDelayMs, randomFn });
      attempt++;
      log(
        `[sync-gdrive] Retryable Drive API error (attempt ${attempt}/${maxRetries}) for "gdrive ${args[0] ?? ''} ${args[1] ?? ''}"; backing off ${delayMs}ms...`
      );
      await sleep(delayMs);
    }
  }
}

function isExistingDirectory(targetPath, fsImpl = fs) {
  try {
    return fsImpl.statSync(targetPath).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Detects a mounted local Google Drive for Desktop `repo/agentCast/dist` directory when available.
 * - Returns `null` when `--api` or `AGENTCAST_GDRIVE_FORCE_API=1` is set.
 * - Uses `AGENTCAST_GDRIVE_LOCAL_DIST_DIR` when explicitly configured.
 * - Skips auto-detection if a custom `AGENTCAST_GDRIVE_DIST_FOLDER_ID` is set (to avoid writing to the wrong folder).
 * - Scans `~/Library/CloudStorage/GoogleDrive-*` for `マイドライブ/repo/agentCast/dist` and `My Drive/repo/agentCast/dist`.
 */
export function detectLocalDriveDistDir({
  argv = process.argv.slice(2),
  env = process.env,
  distFolderId = DEFAULT_DIST_FOLDER_ID,
  homeDir = os.homedir(),
  fsImpl = fs,
} = {}) {
  if (argv.includes('--api') || env.AGENTCAST_GDRIVE_FORCE_API === '1') {
    return null;
  }

  if (env.AGENTCAST_GDRIVE_LOCAL_DIST_DIR) {
    const explicit = path.resolve(env.AGENTCAST_GDRIVE_LOCAL_DIST_DIR.trim());
    if (!isExistingDirectory(explicit, fsImpl)) {
      throw new Error(
        `AGENTCAST_GDRIVE_LOCAL_DIST_DIR does not exist or is not a directory: ${explicit}`
      );
    }
    return explicit;
  }

  if (distFolderId !== DEFAULT_DIST_FOLDER_ID) {
    return null;
  }

  const cloudStorageDir = path.join(homeDir, 'Library', 'CloudStorage');
  if (!isExistingDirectory(cloudStorageDir, fsImpl)) {
    return null;
  }

  let entries = [];
  try {
    entries = fsImpl
      .readdirSync(cloudStorageDir)
      .filter((name) => name.startsWith('GoogleDrive-'))
      .sort();
  } catch {
    return null;
  }

  for (const mountName of entries) {
    for (const driveRoot of ['マイドライブ', 'My Drive']) {
      const candidate = path.join(cloudStorageDir, mountName, driveRoot, 'repo', 'agentCast', 'dist');
      if (isExistingDirectory(candidate, fsImpl)) {
        return candidate;
      }
    }
  }

  return null;
}

function collectFilesRel(dir, prefix = '') {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFilesRel(abs, rel));
    } else {
      results.push(rel);
    }
  }
  return results;
}

function orderRelFilesForSync(allRelFiles) {
  // IMPORTANT: Always sync build-meta.json LAST so Chrome's dev-reloader triggers only after all assets finish syncing!
  return [
    ...allRelFiles.filter((f) => f !== 'build-meta.json').sort(),
    ...allRelFiles.filter((f) => f === 'build-meta.json'),
  ];
}

function sha256File(absPath) {
  return crypto.createHash('sha256').update(fs.readFileSync(absPath)).digest('hex');
}

export function loadAllCache(targetCachePath = defaultCachePath) {
  if (!fs.existsSync(targetCachePath)) {
    return { targets: {} };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(targetCachePath, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.targets && typeof parsed.targets === 'object') {
      return parsed;
    }
    return { targets: {} };
  } catch {
    return { targets: {} };
  }
}

export function saveAllCache(allCache, targetCachePath = defaultCachePath) {
  const dir = path.dirname(targetCachePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${targetCachePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmpPath, JSON.stringify(allCache, null, 2));
  fs.renameSync(tmpPath, targetCachePath);
}

export function syncToLocalDriveDir({
  distDir = defaultDistDir,
  localDistDir,
  targetSubfolderName,
  log = console.log,
}) {
  const targetDir = path.join(localDistDir, targetSubfolderName);
  fs.mkdirSync(targetDir, { recursive: true });

  log(`[sync-gdrive] Local Google Drive mount detected; syncing dist/chrome-mv3 -> ${targetDir}/...`);

  const orderedRelFiles = orderRelFilesForSync(collectFilesRel(distDir));
  let copiedCount = 0;
  let skippedCount = 0;

  for (const relPath of orderedRelFiles) {
    const srcAbs = path.join(distDir, relPath);
    const dstAbs = path.join(targetDir, relPath);
    const srcDigest = sha256File(srcAbs);

    if (relPath !== 'build-meta.json' && fs.existsSync(dstAbs) && sha256File(dstAbs) === srcDigest) {
      skippedCount++;
      continue;
    }

    fs.mkdirSync(path.dirname(dstAbs), { recursive: true });
    const tmpDst = `${dstAbs}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
    fs.copyFileSync(srcAbs, tmpDst);
    fs.renameSync(tmpDst, dstAbs);
    log(`  ⇢ copied ${relPath}`);
    copiedCount++;
  }

  log(`[sync-gdrive] Done (local mount)! (${copiedCount} synced, ${skippedCount} unchanged). Target dir: ${targetDir}`);
  return { mode: 'local', copiedCount, skippedCount, targetDir };
}

export async function runSyncCli(options = {}) {
  const argv = options.argv ?? process.argv.slice(2);
  const env = options.env ?? process.env;
  const distDir = options.distDir ?? defaultDistDir;
  const targetCachePath = options.cachePath ?? defaultCachePath;
  const homeDir = options.homeDir ?? os.homedir();
  const log = options.log ?? console.log;
  const warn = options.warn ?? console.warn;

  const distFolderId = resolveDistFolderId(env);
  const targetSubfolderName = resolveTargetSubfolderName(
    argv,
    env,
    options.getBranch ?? (() => detectGitBranch(rootDir))
  );

  if (!fs.existsSync(distDir)) {
    throw new Error('dist/chrome-mv3 does not exist. Run "pnpm build" first.');
  }

  const localDistDir = detectLocalDriveDistDir({
    argv,
    env,
    distFolderId,
    homeDir,
    fsImpl: options.fsImpl ?? fs,
  });
  if (localDistDir) {
    return syncToLocalDriveDir({
      distDir,
      localDistDir,
      targetSubfolderName,
      log,
    });
  }

  const maxRetries = options.maxRetries ?? resolveNonNegativeInt(env.AGENTCAST_GDRIVE_MAX_RETRIES, DEFAULT_MAX_RETRIES);
  const baseDelayMs = options.baseDelayMs ?? resolveNonNegativeInt(env.AGENTCAST_GDRIVE_RETRY_BASE_MS, DEFAULT_BASE_DELAY_MS);
  const maxDelayMs = options.maxDelayMs ?? resolveNonNegativeInt(env.AGENTCAST_GDRIVE_RETRY_MAX_MS, DEFAULT_MAX_DELAY_MS);
  const execGdrive = options.execGdrive ?? defaultExecGdrive;
  const sleep = options.sleep ?? defaultSleep;
  const randomFn = options.randomFn ?? Math.random;

  // Use for idempotent Drive commands (readonly ls, mutate update).
  const runIdempotentGdrive = (args) =>
    runGdriveWithRetry(args, {
      maxRetries,
      baseDelayMs,
      maxDelayMs,
      execGdrive,
      sleep,
      randomFn,
      log: warn,
    });

  const folderListings = new Map();

  async function listFolderJson(folderId, { forceRefresh = false } = {}) {
    if (!forceRefresh && folderListings.has(folderId)) {
      return folderListings.get(folderId);
    }
    const out = await runIdempotentGdrive(['readonly', 'ls', folderId, '--json']);
    if (!out) {
      folderListings.set(folderId, []);
      return [];
    }
    const parsed = JSON.parse(out);
    const items = Array.isArray(parsed) ? parsed : parsed.files || parsed.items || [];
    folderListings.set(folderId, items);
    return items;
  }

  function findFolderItem(items, folderName) {
    return items.find(
      (item) =>
        item.name === folderName &&
        (item.mimeType === 'application/vnd.google-apps.folder' || item.type === 'folder')
    );
  }

  async function ensureSubfolder(parentId, folderName) {
    const items = await listFolderJson(parentId);
    const existing = findFolderItem(items, folderName);
    if (existing?.id) {
      return existing.id;
    }

    // Re-check folder listing before retrying mkdir so a partially succeeded 5xx/timeout never creates duplicates.
    let attempt = 0;
    while (true) {
      try {
        const createdRaw = String(
          (await execGdrive(['mutate', 'mkdir', folderName, '--parent', parentId, '--json'])) ?? ''
        ).trim();
        try {
          const created = JSON.parse(createdRaw);
          if (created?.id) {
            const cachedList = folderListings.get(parentId) || [];
            cachedList.push({
              id: created.id,
              name: folderName,
              mimeType: 'application/vnd.google-apps.folder',
            });
            folderListings.set(parentId, cachedList);
            return created.id;
          }
        } catch {
          // Fallback lookup
        }
        const refreshed = await listFolderJson(parentId, { forceRefresh: true });
        const found = findFolderItem(refreshed, folderName) ?? refreshed.find((item) => item.name === folderName);
        if (!found?.id) {
          throw new Error(`Failed to create or locate Drive folder "${folderName}" under ${parentId}`);
        }
        return found.id;
      } catch (err) {
        if (attempt >= maxRetries || !isRetryableGdriveError(err)) {
          throw err;
        }
        const delayMs = computeBackoffDelayMs(attempt, { baseDelayMs, maxDelayMs, randomFn });
        attempt++;
        warn(
          `[sync-gdrive] Retryable Drive API error on mkdir "${folderName}" (attempt ${attempt}/${maxRetries}); backing off ${delayMs}ms and checking for existing folder...`
        );
        await sleep(delayMs);
        const refreshed = await listFolderJson(parentId, { forceRefresh: true });
        const alreadyCreated = findFolderItem(refreshed, folderName);
        if (alreadyCreated?.id) {
          return alreadyCreated.id;
        }
      }
    }
  }

  async function uploadFileWithoutDuplicates(parentFolderId, baseName, absPath, relPath) {
    // Re-check folder listing before retrying upload so a server-side created item is updated instead of duplicated.
    let attempt = 0;
    while (true) {
      try {
        const raw = String(
          (await execGdrive(['mutate', 'upload', absPath, '--json', '--parent', parentFolderId])) ?? ''
        ).trim();
        let fileId;
        try {
          const parsed = JSON.parse(raw);
          fileId = parsed?.id;
        } catch {
          // Lookup if --json format varied
        }
        if (!fileId) {
          const found = (await listFolderJson(parentFolderId, { forceRefresh: true })).find(
            (item) => item.name === baseName
          );
          fileId = found?.id;
        }
        if (fileId && folderListings.has(parentFolderId)) {
          folderListings.get(parentFolderId).push({ id: fileId, name: baseName });
        }
        log(`  + uploaded ${relPath}`);
        return fileId;
      } catch (err) {
        if (attempt >= maxRetries || !isRetryableGdriveError(err)) {
          throw err;
        }
        const delayMs = computeBackoffDelayMs(attempt, { baseDelayMs, maxDelayMs, randomFn });
        attempt++;
        warn(
          `[sync-gdrive] Retryable Drive API error on upload "${relPath}" (attempt ${attempt}/${maxRetries}); backing off ${delayMs}ms and checking for existing file...`
        );
        await sleep(delayMs);
        const refreshed = await listFolderJson(parentFolderId, { forceRefresh: true });
        const existingAfterError = refreshed.find((item) => item.name === baseName);
        if (existingAfterError?.id) {
          await runIdempotentGdrive(['mutate', 'update', existingAfterError.id, absPath]);
          log(`  ↻ updated ${relPath}`);
          return existingAfterError.id;
        }
      }
    }
  }

  const cacheKey = `${distFolderId}/${targetSubfolderName}`;
  const parentDesc =
    distFolderId === DEFAULT_DIST_FOLDER_ID
      ? 'repo/agentCast/dist'
      : `custom-dist(${distFolderId})`;
  log(
    `[sync-gdrive] Syncing dist/chrome-mv3 -> Google Drive (${parentDesc}/${targetSubfolderName}/)...`
  );
  const allCache = loadAllCache(targetCachePath);
  const cache = allCache.targets[cacheKey] || { folders: {}, files: {} };
  allCache.targets[cacheKey] = cache;

  const unpackedRootId = cache.folders[''] || (await ensureSubfolder(distFolderId, targetSubfolderName));
  if (cache.folders[''] !== unpackedRootId) {
    cache.folders[''] = unpackedRootId;
    saveAllCache(allCache, targetCachePath);
  }

  const orderedRelFiles = orderRelFilesForSync(collectFilesRel(distDir));

  let uploadedCount = 0;
  let skippedCount = 0;

  for (const relPath of orderedRelFiles) {
    const absPath = path.join(distDir, relPath);
    const digest = sha256File(absPath);
    const cached = cache.files[relPath];

    if (cached?.id && cached.sha256 === digest && relPath !== 'build-meta.json') {
      skippedCount++;
      continue;
    }

    const dirName = path.posix.dirname(relPath);
    let parentFolderId = unpackedRootId;
    if (dirName && dirName !== '.') {
      if (cache.folders[dirName]) {
        parentFolderId = cache.folders[dirName];
      } else {
        let currentParent = unpackedRootId;
        let builtPath = '';
        for (const segment of dirName.split('/')) {
          builtPath = builtPath ? `${builtPath}/${segment}` : segment;
          if (cache.folders[builtPath]) {
            currentParent = cache.folders[builtPath];
          } else {
            currentParent = await ensureSubfolder(currentParent, segment);
            cache.folders[builtPath] = currentParent;
            saveAllCache(allCache, targetCachePath);
          }
        }
        parentFolderId = currentParent;
      }
    }

    const baseName = path.posix.basename(relPath);
    let fileId = cached?.id;

    if (!fileId) {
      const existingInFolder = (await listFolderJson(parentFolderId)).find(
        (item) => item.name === baseName
      );
      if (existingInFolder?.id) {
        fileId = existingInFolder.id;
      }
    }

    if (fileId) {
      await runIdempotentGdrive(['mutate', 'update', fileId, absPath]);
      log(`  ↻ updated ${relPath}`);
    } else {
      fileId = await uploadFileWithoutDuplicates(parentFolderId, baseName, absPath, relPath);
    }

    cache.files[relPath] = { id: fileId, sha256: digest };
    saveAllCache(allCache, targetCachePath);
    uploadedCount++;
  }

  saveAllCache(allCache, targetCachePath);
  log(
    `[sync-gdrive] Done! (${uploadedCount} synced, ${skippedCount} unchanged). Target folder: ${parentDesc}/${targetSubfolderName} (${unpackedRootId})`
  );
  return { mode: 'api', uploadedCount, skippedCount, unpackedRootId };
}

const isMainModule =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMainModule) {
  runSyncCli().catch((err) => {
    console.error(`[sync-gdrive] Failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
