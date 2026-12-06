import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/storage/db', () => {
  const makeTable = () => ({
    toArray: vi.fn(async () => []),
    clear: vi.fn(async () => {}),
    bulkPut: vi.fn(async () => {}),
  });
  const episodes = makeTable();
  const chapterAudio = makeTable();
  const feedItems = makeTable();
  const watchTargets = makeTable();
  const videoDigests = makeTable();
  return {
    db: {
      episodes,
      chapterAudio,
      feedItems,
      watchTargets,
      videoDigests,
      transaction: vi.fn(async (_mode: string, _tables: unknown[], fn: () => Promise<void>) => {
        await fn();
      }),
    },
    getSettings: vi.fn(async () => ({
      hostAName: 'カイ',
      hostBName: 'ミオ',
      geminiApiKey: 'AIza-secret-gemini-key',
      openaiApiKey: 'sk-secret-openai-key',
    })),
    saveSettings: vi.fn(async () => ({})),
  };
});

import * as dbMod from '../src/storage/db';
import {
  BACKUP_FORMAT_ID,
  BACKUP_FORMAT_VERSION,
  exportAgentCastBackup,
  importAgentCastBackup,
  parseAgentCastBackupJson,
} from '../src/shared/backup-utils';

describe('backup-utils parsing, validation & security defaults', () => {
  it('parses a valid AgentCastBackupV1 JSON payload with complete collection structures', () => {
    const raw = JSON.stringify({
      format: BACKUP_FORMAT_ID,
      version: BACKUP_FORMAT_VERSION,
      exportedAt: '2026-12-05T08:30:00.000Z',
      includesAudio: true,
      includesApiKeys: false,
      settings: { hostAName: 'カイ', hostBName: 'ミオ', targetDurationMin: 20 },
      episodes: [
        {
          id: 'ep-1',
          title: 'テスト番組',
          chapters: [
            {
              id: 'ch-0',
              index: 0,
              title: 'チャプター1',
              turns: [],
              sourceItems: [],
            },
          ],
        },
      ],
      chapterAudio: [
        {
          chapterKey: 'ep-1:0',
          episodeId: 'ep-1',
          chapterIndex: 0,
          mimeType: 'audio/wav',
          durationSec: 12,
          createdAt: '2026-12-05T08:00:00.000Z',
          dataBase64: 'UklGRg==',
        },
      ],
      feedItems: [{ id: 'fi-1', title: '記事1', url: 'https://example.com/1' }],
      watchTargets: [
        {
          id: 'yt:UC123',
          platform: 'youtube',
          name: 'YouTubeCh',
          url: 'https://www.youtube.com/channel/UC123',
          enabled: true,
          addedAt: '2026-12-05T08:00:00.000Z',
          lastSeenItemIds: [],
          newCount: 0,
          latestItems: [],
          status: 'quiet',
        },
      ],
      videoDigests: [
        {
          videoId: 'vid-1',
          url: 'https://www.youtube.com/watch?v=vid-1',
          title: '動画1',
          summary: ['要点1'],
          keyPoints: [],
        },
      ],
    });

    const parsed = parseAgentCastBackupJson(raw);
    expect(parsed.format).toBe('agentcast-backup');
    expect(parsed.version).toBe(1);
    expect(parsed.includesAudio).toBe(true);
    expect(parsed.includesApiKeys).toBe(false);
    expect(parsed.settings.hostAName).toBe('カイ');
    expect(parsed.episodes).toHaveLength(1);
    expect(parsed.episodes[0].chapters).toHaveLength(1);
    expect(parsed.chapterAudio).toHaveLength(1);
    expect(parsed.feedItems).toHaveLength(1);
    expect(parsed.watchTargets).toHaveLength(1);
    expect(parsed.videoDigests).toHaveLength(1);
  });

  it('rejects malformed JSON, unsupported versions, and records missing required collection fields', () => {
    expect(() => parseAgentCastBackupJson('{bad-json')).toThrow(/JSON/);
    expect(() =>
      parseAgentCastBackupJson(JSON.stringify({ format: 'other', version: 1 }))
    ).toThrow(/未対応/);
    expect(() =>
      parseAgentCastBackupJson(JSON.stringify({ format: BACKUP_FORMAT_ID, version: 99 }))
    ).toThrow(/未対応/);
    expect(() =>
      parseAgentCastBackupJson(
        JSON.stringify({
          format: BACKUP_FORMAT_ID,
          version: BACKUP_FORMAT_VERSION,
          episodes: [{ id: 'ep-broken', title: 'chapters欠落' }],
        })
      )
    ).toThrow(/chapters/);
    expect(() =>
      parseAgentCastBackupJson(
        JSON.stringify({
          format: BACKUP_FORMAT_ID,
          version: BACKUP_FORMAT_VERSION,
          watchTargets: [
            {
              id: 'yt:broken',
              platform: 'youtube',
              name: 'BrokenTarget',
              url: 'https://www.youtube.com/@broken',
              enabled: true,
              status: 'active',
            },
          ],
        })
      )
    ).toThrow(/watchTargets\[0\]/);
    expect(() =>
      parseAgentCastBackupJson(
        JSON.stringify({
          format: BACKUP_FORMAT_ID,
          version: BACKUP_FORMAT_VERSION,
          videoDigests: [{ videoId: 'vid-broken', url: 'https://youtu.be/x', title: 't' }],
        })
      )
    ).toThrow(/videoDigests\[0\]/);
  });

  it('redacts API keys by default when exporting unless includeApiKeys: true is passed', async () => {
    const defaultExport = await exportAgentCastBackup();
    expect(defaultExport.includesApiKeys).toBe(false);
    expect(defaultExport.settings.geminiApiKey).toBe('');
    expect(defaultExport.settings.openaiApiKey).toBe('');

    const optInExport = await exportAgentCastBackup({ includeApiKeys: true });
    expect(optInExport.includesApiKeys).toBe(true);
    expect(optInExport.settings.geminiApiKey).toBe('AIza-secret-gemini-key');
    expect(optInExport.settings.openaiApiKey).toBe('sk-secret-openai-key');
  });

  it('returns partial-success summary with settingsError if saveSettings throws after DB commit', async () => {
    vi.mocked(dbMod.saveSettings).mockRejectedValueOnce(new Error('storage quota exceeded'));
    const backup = parseAgentCastBackupJson(
      JSON.stringify({
        format: BACKUP_FORMAT_ID,
        version: BACKUP_FORMAT_VERSION,
        includesAudio: false,
        includesApiKeys: false,
        settings: { hostAName: 'カイ', autoScheduleEnabled: true },
        episodes: [
          {
            id: 'ep-1',
            title: '番組',
            chapters: [],
          },
        ],
      })
    );

    const summary = await importAgentCastBackup(backup);
    expect(summary.episodes).toBe(1);
    expect(summary.settingsRestored).toBe(false);
    expect(summary.settingsError).toContain('storage quota exceeded');
  });
});
