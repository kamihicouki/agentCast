import {
  db,
  getSettings,
  saveSettings,
  type ChapterAudioRecord,
} from '../storage/db';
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
  settingsRestored: boolean;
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

/**
 * Collects all user settings, episodes, optional audio blobs, feed items,
 * watch targets, and video digests into a portable JSON backup object.
 */
export async function exportAgentCastBackup(
  options: ExportBackupOptions = {}
): Promise<AgentCastBackupV1> {
  const includeAudio = options.includeAudio !== false;
  const includeApiKeys = options.includeApiKeys !== false;

  const [rawSettings, episodes, audioRecords, feedItems, watchTargets, videoDigests] =
    await Promise.all([
      getSettings(),
      db.episodes.toArray(),
      includeAudio ? db.chapterAudio.toArray() : Promise.resolve<ChapterAudioRecord[]>([]),
      db.feedItems.toArray(),
      db.watchTargets.toArray(),
      db.videoDigests.toArray(),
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
  };
}

/**
 * Validates and parses a JSON string into an AgentCastBackupV1 payload.
 */
export function parseAgentCastBackupJson(jsonText: string): AgentCastBackupV1 {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    throw new Error('バックアップファイルが正しい JSON 形式ではありません。');
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('バックアップデータの形式が不正です。');
  }
  const obj = parsed as Partial<AgentCastBackupV1>;
  if (obj.format !== BACKUP_FORMAT_ID || obj.version !== BACKUP_FORMAT_VERSION) {
    throw new Error('未対応のバックアップ形式またはバージョンです。');
  }

  return {
    format: BACKUP_FORMAT_ID,
    version: BACKUP_FORMAT_VERSION,
    exportedAt: typeof obj.exportedAt === 'string' ? obj.exportedAt : '',
    includesAudio: Boolean(obj.includesAudio),
    includesApiKeys: Boolean(obj.includesApiKeys),
    settings: obj.settings && typeof obj.settings === 'object' ? obj.settings : {},
    episodes: Array.isArray(obj.episodes) ? obj.episodes : [],
    chapterAudio: Array.isArray(obj.chapterAudio) ? obj.chapterAudio : [],
    feedItems: Array.isArray(obj.feedItems) ? obj.feedItems : [],
    watchTargets: Array.isArray(obj.watchTargets) ? obj.watchTargets : [],
    videoDigests: Array.isArray(obj.videoDigests) ? obj.videoDigests : [],
  };
}

/**
 * Imports a validated AgentCastBackupV1 into IndexedDB and chrome.storage.local.
 * Defaults to 'merge' (upsert) so existing local data is preserved unless overwritten by matching IDs.
 */
export async function importAgentCastBackup(
  backup: AgentCastBackupV1,
  options: ImportBackupOptions = {}
): Promise<BackupSummary> {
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

  await db.transaction(
    'rw',
    [db.episodes, db.chapterAudio, db.feedItems, db.watchTargets, db.videoDigests],
    async () => {
      if (mode === 'replace') {
        await Promise.all([
          db.episodes.clear(),
          db.chapterAudio.clear(),
          db.feedItems.clear(),
          db.watchTargets.clear(),
          db.videoDigests.clear(),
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
    }
  );

  let settingsRestored = false;
  if (backup.settings && Object.keys(backup.settings).length > 0) {
    const patch: Partial<ExtensionSettings> = { ...backup.settings };
    // Avoid clobbering existing local API keys when importing a key-stripped backup in merge mode
    if (mode === 'merge' && !backup.includesApiKeys) {
      if (!patch.geminiApiKey) delete patch.geminiApiKey;
      if (!patch.openaiApiKey) delete patch.openaiApiKey;
    }
    await saveSettings(patch);
    settingsRestored = true;
  }

  return {
    episodes: backup.episodes.length,
    chapterAudio: audioRecords.length,
    feedItems: backup.feedItems.length,
    watchTargets: backup.watchTargets.length,
    videoDigests: backup.videoDigests.length,
    settingsRestored,
  };
}

/**
 * Triggers a browser download of the serialized JSON backup file.
 */
export async function downloadAgentCastBackup(
  options: ExportBackupOptions = {}
): Promise<{ fileName: string; summary: BackupSummary }> {
  const backup = await exportAgentCastBackup(options);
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
