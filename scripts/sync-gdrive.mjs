import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const distDir = path.resolve(rootDir, 'dist/chrome-mv3');
const cachePath = path.resolve(rootDir, '.gdrive-sync-cache.json');

export const DEFAULT_DIST_FOLDER_ID = '1aceEe4Evu3pJ1j-647l0d1PtaEGkJF9Y';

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

function runGdrive(args) {
  const out = execFileSync('gdrive', args, { encoding: 'utf8' });
  return out.trim();
}

function listFolderJson(folderId) {
  const out = runGdrive(['readonly', 'ls', folderId, '--json']);
  if (!out) return [];
  const parsed = JSON.parse(out);
  return Array.isArray(parsed) ? parsed : parsed.files || parsed.items || [];
}

function ensureSubfolder(parentId, folderName) {
  const items = listFolderJson(parentId);
  const existing = items.find(
    (item) =>
      item.name === folderName &&
      (item.mimeType === 'application/vnd.google-apps.folder' || item.type === 'folder')
  );
  if (existing?.id) {
    return existing.id;
  }
  const createdRaw = runGdrive(['mutate', 'mkdir', folderName, '--parent', parentId, '--json']);
  try {
    const created = JSON.parse(createdRaw);
    if (created?.id) return created.id;
  } catch {
    // Fallback lookup
  }
  const refreshed = listFolderJson(parentId);
  const found = refreshed.find((item) => item.name === folderName);
  if (!found?.id) {
    throw new Error(`Failed to create or locate Drive folder "${folderName}" under ${parentId}`);
  }
  return found.id;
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

function sha256File(absPath) {
  return crypto.createHash('sha256').update(fs.readFileSync(absPath)).digest('hex');
}

function loadAllCache() {
  if (!fs.existsSync(cachePath)) {
    return { targets: {} };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.targets && typeof parsed.targets === 'object') {
      return parsed;
    }
    return { targets: {} };
  } catch {
    return { targets: {} };
  }
}

function saveAllCache(allCache) {
  fs.writeFileSync(cachePath, JSON.stringify(allCache, null, 2));
}

export function runSyncCli() {
  const distFolderId = resolveDistFolderId();
  const targetSubfolderName = resolveTargetSubfolderName();

  if (!fs.existsSync(distDir)) {
    throw new Error('dist/chrome-mv3 does not exist. Run "pnpm build" first.');
  }

  const cacheKey = `${distFolderId}/${targetSubfolderName}`;
  const parentDesc =
    distFolderId === DEFAULT_DIST_FOLDER_ID
      ? 'repo/agentCast/dist'
      : `custom-dist(${distFolderId})`;
  console.log(
    `[sync-gdrive] Syncing dist/chrome-mv3 -> Google Drive (${parentDesc}/${targetSubfolderName}/)...`
  );
  const allCache = loadAllCache();
  const cache = allCache.targets[cacheKey] || { folders: {}, files: {} };
  allCache.targets[cacheKey] = cache;

  const unpackedRootId = ensureSubfolder(distFolderId, targetSubfolderName);
  cache.folders[''] = unpackedRootId;

  const allRelFiles = collectFilesRel(distDir);
  // IMPORTANT: Always upload build-meta.json LAST so Chrome's dev-reloader triggers only after all assets finish syncing!
  const orderedRelFiles = [
    ...allRelFiles.filter((f) => f !== 'build-meta.json').sort(),
    ...allRelFiles.filter((f) => f === 'build-meta.json'),
  ];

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
          currentParent = ensureSubfolder(currentParent, segment);
          cache.folders[builtPath] = currentParent;
        }
        parentFolderId = currentParent;
      }
    }

    const baseName = path.posix.basename(relPath);
    let fileId = cached?.id;

    if (!fileId) {
      const existingInFolder = listFolderJson(parentFolderId).find((item) => item.name === baseName);
      if (existingInFolder?.id) {
        fileId = existingInFolder.id;
      }
    }

    if (fileId) {
      runGdrive(['mutate', 'update', fileId, absPath]);
      console.log(`  ↻ updated ${relPath}`);
    } else {
      const raw = runGdrive(['mutate', 'upload', absPath, '--json', '--parent', parentFolderId]);
      try {
        const parsed = JSON.parse(raw);
        fileId = parsed?.id;
      } catch {
        // Lookup if --json format varied
      }
      if (!fileId) {
        const found = listFolderJson(parentFolderId).find((item) => item.name === baseName);
        fileId = found?.id;
      }
      console.log(`  + uploaded ${relPath}`);
    }

    cache.files[relPath] = { id: fileId, sha256: digest };
    uploadedCount++;
  }

  saveAllCache(allCache);
  console.log(
    `[sync-gdrive] Done! (${uploadedCount} synced, ${skippedCount} unchanged). Target folder: ${parentDesc}/${targetSubfolderName} (${unpackedRootId})`
  );
}

const isMainModule =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMainModule) {
  runSyncCli();
}
