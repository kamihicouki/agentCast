import {
  db,
  getSettings,
  saveSettings,
  type ChapterAudioRecord,
  type DeepDiveScriptRecord,
} from '../storage/db';
import { requireDataConsent } from './data-consent';
import { blobToBase64 } from './publish-utils';
import type {
  ExtensionSettings,
  FeedItem,
  PodcastEpisode,
  VideoDigest,
  WatchTarget,
} from './types';

export const BACKUP_FORMAT_ID = 'agentcast-backup' as const;
export const BACKUP_FORMAT_VERSION = 1 as const;

export interface SerializedChapterAudio {
  chapterKey: string;
  episodeId: string;
  chapterIndex: number;
  mimeType: string;
  durationSec: number;
  createdAt: string;
  dataBase64: string;
}

export interface AgentCastBackupV1 {
  format: typeof BACKUP_FORMAT_ID;
  version: typeof BACKUP_FORMAT_VERSION;
  exportedAt: string;
  includesAudio: boolean;
  includesApiKeys: boolean;
  settings: Partial<ExtensionSettings>;
  episodes: PodcastEpisode[];
  chapterAudio: SerializedChapterAudio[];
  feedItems: FeedItem[];
  watchTargets: WatchTarget[];
  videoDigests: VideoDigest[];
  deepDiveScripts?: DeepDiveScriptRecord[];
}

export interface ExportBackupOptions {
  includeAudio?: boolean;
  includeApiKeys?: boolean;
}

export interface ImportBackupOptions {
  mode?: 'merge' | 'replace';
}

export interface BackupSummary {
  episodes: number;
  chapterAudio: number;
  feedItems: number;
  watchTargets: number;
  videoDigests: number;
  deepDiveScripts?: number;
  settingsRestored: boolean;
  settingsError?: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function base64ToBlob(base64: string, mimeType: string): Blob {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mimeType || 'application/octet-stream' });
}

function formatBackupFilename(date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `agentcast-backup-${y}${m}${d}-${hh}${mm}.json`;
}

function validateEpisodesArray(raw: unknown): PodcastEpisode[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new Error('バックアップ内の episodes が配列ではありません。');
  }
  for (let i = 0; i < raw.length; i++) {
    const ep = raw[i];
    if (
      !isPlainRecord(ep) ||
      typeof ep.id !== 'string' ||
      !ep.id.trim() ||
      typeof ep.title !== 'string' ||
      !Array.isArray(ep.chapters)
    ) {
      throw new Error(`バックアップ内の episodes[${i}] に必須フィールド（id / title / chapters）がありません。`);
    }
    for (let j = 0; j < ep.chapters.length; j++) {
      const ch = ep.chapters[j];
      if (
        !isPlainRecord(ch) ||
        typeof ch.id !== 'string' ||
        typeof ch.index !== 'number' ||
        typeof ch.title !== 'string' ||
        !Array.isArray(ch.turns) ||
        !Array.isArray(ch.sourceItems)
      ) {
        throw new Error(
          `バックアップ内の episodes[${i}].chapters[${j}] の構造が不正です。`
        );
      }
    }
  }
  return raw as PodcastEpisode[];
}

function validateChapterAudioArray(raw: unknown): SerializedChapterAudio[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new Error('バックアップ内の chapterAudio が配列ではありません。');
  }
  for (let i = 0; i < raw.length; i++) {
    const rec = raw[i];
    if (
      !isPlainRecord(rec) ||
      typeof rec.chapterKey !== 'string' ||
      !rec.chapterKey.trim() ||
      typeof rec.episodeId !== 'string' ||
      typeof rec.chapterIndex !== 'number' ||
      typeof rec.dataBase64 !== 'string'
    ) {
      throw new Error(`バックアップ内の chapterAudio[${i}] の構造が不正です。`);
    }
  }
  return raw as SerializedChapterAudio[];
}

function validateFeedItemsArray(raw: unknown): FeedItem[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new Error('バックアップ内の feedItems が配列ではありません。');
  }
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (
      !isPlainRecord(item) ||
      typeof item.id !== 'string' ||
      !item.id.trim() ||
      typeof item.title !== 'string' ||
      typeof item.url !== 'string'
    ) {
      throw new Error(`バックアップ内の feedItems[${i}] に必須フィールド（id / title / url）がありません。`);
    }
  }
  return raw as FeedItem[];
}

function validateWatchTargetsArray(raw: unknown): WatchTarget[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new Error('バックアップ内の watchTargets が配列ではありません。');
  }
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (
      !isPlainRecord(item) ||
      typeof item.id !== 'string' ||
      !item.id.trim() ||
      (item.platform !== 'youtube' && item.platform !== 'x') ||
      typeof item.name !== 'string' ||
      typeof item.url !== 'string' ||
      typeof item.enabled !== 'boolean' ||
      !Array.isArray(item.latestItems) ||
      !Array.isArray(item.lastSeenItemIds)
    ) {
      throw new Error(
        `バックアップ内の watchTargets[${i}] の構造が不正です（latestItems / lastSeenItemIds を含む必須フィールドが必要です）。`
      );
    }
  }
  return raw as WatchTarget[];
}

function validateVideoDigestsArray(raw: unknown): VideoDigest[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new Error('バックアップ内の videoDigests が配列ではありません。');
  }
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (
      !isPlainRecord(item) ||
      typeof item.videoId !== 'string' ||
      !item.videoId.trim() ||
      typeof item.url !== 'string' ||
      typeof item.title !== 'string' ||
      !Array.isArray(item.summary) ||
      !Array.isArray(item.keyPoints)
    ) {
      throw new Error(
        `バックアップ内の videoDigests[${i}] の構造が不正です（summary / keyPoints 配列を含む必須フィールドが必要です）。`
      );
    }
  }
  return raw as VideoDigest[];
}

function validateDeepDiveScriptsArray(raw: unknown): DeepDiveScriptRecord[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new Error('バックアップ内の deepDiveScripts が配列ではありません。');
  }
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (
      !isPlainRecord(item) ||
      typeof item.episodeId !== 'string' ||
      !item.episodeId.trim() ||
      typeof item.keyword !== 'string' ||
      !isPlainRecord(item.sceneScript)
    ) {
      throw new Error(
        `バックアップ内の deepDiveScripts[${i}] の構造が不正です（episodeId / keyword / sceneScript が必要です）。`
      );
    }
  }
  return raw as unknown as DeepDiveScriptRecord[];
}

/**
 * Collects all user settings, episodes, optional audio blobs, feed items,
 * watch targets, and video digests into a portable JSON backup object.
 * API keys are omitted by default (`includeApiKeys: false`) unless explicitly opted in.
 */
export async function exportAgentCastBackup(
  options: ExportBackupOptions = {}
): Promise<AgentCastBackupV1> {
  await requireDataConsent();
  const includeAudio = options.includeAudio !== false;
  const includeApiKeys = options.includeApiKeys === true;

  const [rawSettings, episodes, audioRecords, feedItems, watchTargets, videoDigests, deepDiveScripts] =
    await Promise.all([
      getSettings(),
      db.episodes.toArray(),
      includeAudio ? db.chapterAudio.toArray() : Promise.resolve<ChapterAudioRecord[]>([]),
      db.feedItems.toArray(),
      db.watchTargets.toArray(),
      db.videoDigests.toArray(),
      db.deepDiveScripts ? db.deepDiveScripts.toArray() : Promise.resolve<DeepDiveScriptRecord[]>([]),
    ]);

  const settings: Partial<ExtensionSettings> = includeApiKeys
    ? { ...rawSettings }
    : { ...rawSettings, geminiApiKey: '', openaiApiKey: '' };

  const chapterAudio: SerializedChapterAudio[] = [];
  for (const rec of audioRecords) {
    if (!rec.blob) continue;
    const dataBase64 = await blobToBase64(rec.blob);
    chapterAudio.push({
      chapterKey: rec.chapterKey,
      episodeId: rec.episodeId,
      chapterIndex: rec.chapterIndex,
      mimeType: rec.mimeType || rec.blob.type || 'audio/wav',
      durationSec: rec.durationSec || 0,
      createdAt: rec.createdAt || new Date().toISOString(),
      dataBase64,
    });
  }

  return {
    format: BACKUP_FORMAT_ID,
    version: BACKUP_FORMAT_VERSION,
    exportedAt: new Date().toISOString(),
    includesAudio: includeAudio,
    includesApiKeys: includeApiKeys,
    settings,
    episodes,
    chapterAudio,
    feedItems,
    watchTargets,
    videoDigests,
    deepDiveScripts,
  };
}

/**
 * Validates and parses a JSON string into an AgentCastBackupV1 payload.
 * Rejects malformed records upfront before any IndexedDB or storage mutation occurs.
 */
export function parseAgentCastBackupJson(jsonText: string): AgentCastBackupV1 {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    throw new Error('バックアップファイルが正しい JSON 形式ではありません。');
  }
  if (!isPlainRecord(parsed)) {
    throw new Error('バックアップデータの形式が不正です。');
  }
  if (parsed.format !== BACKUP_FORMAT_ID || parsed.version !== BACKUP_FORMAT_VERSION) {
    throw new Error('未対応のバックアップ形式またはバージョンです。');
  }
  if (parsed.settings !== undefined && !isPlainRecord(parsed.settings)) {
    throw new Error('バックアップ内の settings の形式が不正です。');
  }

  return {
    format: BACKUP_FORMAT_ID,
    version: BACKUP_FORMAT_VERSION,
    exportedAt: typeof parsed.exportedAt === 'string' ? parsed.exportedAt : '',
    includesAudio: Boolean(parsed.includesAudio),
    includesApiKeys: Boolean(parsed.includesApiKeys),
    settings: parsed.settings ? (parsed.settings as Partial<ExtensionSettings>) : {},
    episodes: validateEpisodesArray(parsed.episodes),
    chapterAudio: validateChapterAudioArray(parsed.chapterAudio),
    feedItems: validateFeedItemsArray(parsed.feedItems),
    watchTargets: validateWatchTargetsArray(parsed.watchTargets),
    videoDigests: validateVideoDigestsArray(parsed.videoDigests),
    deepDiveScripts: validateDeepDiveScriptsArray(parsed.deepDiveScripts),
  };
}

/**
 * Imports a validated AgentCastBackupV1 into IndexedDB and chrome.storage.local.
 * Defaults to 'merge' (upsert) so existing local data is preserved unless overwritten by matching IDs.
 * If IndexedDB commits succeed but saveSettings fails, returns a partial-success BackupSummary with `settingsError`.
 */
export async function importAgentCastBackup(
  backup: AgentCastBackupV1,
  options: ImportBackupOptions = {}
): Promise<BackupSummary> {
  await requireDataConsent();
  const mode = options.mode || 'merge';

  const audioRecords: ChapterAudioRecord[] = [];
  for (const item of backup.chapterAudio) {
    if (!item.chapterKey || !item.dataBase64) continue;
    const mimeType = item.mimeType || 'audio/wav';
    audioRecords.push({
      chapterKey: item.chapterKey,
      episodeId: item.episodeId,
      chapterIndex: item.chapterIndex,
      mimeType,
      durationSec: item.durationSec || 0,
      createdAt: item.createdAt || new Date().toISOString(),
      blob: base64ToBlob(item.dataBase64, mimeType),
    });
  }

  const deepDiveScripts = backup.deepDiveScripts || [];
  await db.transaction(
    'rw',
    [db.episodes, db.chapterAudio, db.feedItems, db.watchTargets, db.videoDigests, ...(db.deepDiveScripts ? [db.deepDiveScripts] : [])],
    async () => {
      if (mode === 'replace') {
        await Promise.all([
          db.episodes.clear(),
          db.chapterAudio.clear(),
          db.feedItems.clear(),
          db.watchTargets.clear(),
          db.videoDigests.clear(),
          ...(db.deepDiveScripts ? [db.deepDiveScripts.clear()] : []),
        ]);
      }

      if (backup.episodes.length > 0) {
        await db.episodes.bulkPut(backup.episodes);
      }
      if (audioRecords.length > 0) {
        await db.chapterAudio.bulkPut(audioRecords);
      }
      if (backup.feedItems.length > 0) {
        await db.feedItems.bulkPut(backup.feedItems);
      }
      if (backup.watchTargets.length > 0) {
        await db.watchTargets.bulkPut(backup.watchTargets);
      }
      if (backup.videoDigests.length > 0) {
        await db.videoDigests.bulkPut(backup.videoDigests);
      }
      if (deepDiveScripts.length > 0 && db.deepDiveScripts) {
        await db.deepDiveScripts.bulkPut(deepDiveScripts);
      }
    }
  );

  let settingsRestored = false;
  let settingsError: string | undefined;
  if (backup.settings && Object.keys(backup.settings).length > 0) {
    const patch: Partial<ExtensionSettings> = { ...backup.settings };
    // Avoid clobbering existing local API keys when importing a key-stripped backup in merge mode
    if (mode === 'merge' && !backup.includesApiKeys) {
      if (!patch.geminiApiKey) delete patch.geminiApiKey;
      if (!patch.openaiApiKey) delete patch.openaiApiKey;
    }
    try {
      await saveSettings(patch);
      settingsRestored = true;
    } catch (err) {
      settingsError = err instanceof Error ? err.message : String(err);
    }
  }

  return {
    episodes: backup.episodes.length,
    chapterAudio: audioRecords.length,
    feedItems: backup.feedItems.length,
    watchTargets: backup.watchTargets.length,
    videoDigests: backup.videoDigests.length,
    deepDiveScripts: deepDiveScripts.length,
    settingsRestored,
    ...(settingsError ? { settingsError } : {}),
  };
}

/**
 * Triggers a browser download of the serialized JSON backup file.
 */
export async function downloadAgentCastBackup(
  options: ExportBackupOptions = {}
): Promise<{ fileName: string; summary: BackupSummary }> {
  const backup = await exportAgentCastBackup(options);
  await requireDataConsent();
  const fileName = formatBackupFilename();
  const blob = new Blob([JSON.stringify(backup)], {
    type: 'application/json;charset=utf-8',
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);

  return {
    fileName,
    summary: {
      episodes: backup.episodes.length,
      chapterAudio: backup.chapterAudio.length,
      feedItems: backup.feedItems.length,
      watchTargets: backup.watchTargets.length,
      videoDigests: backup.videoDigests.length,
      settingsRestored: true,
    },
  };
}
