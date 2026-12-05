import { describe, expect, it } from 'vitest';
import {
  BACKUP_FORMAT_ID,
  BACKUP_FORMAT_VERSION,
  parseAgentCastBackupJson,
} from '../src/shared/backup-utils';

describe('backup-utils parsing & validation', () => {
  it('parses a valid AgentCastBackupV1 JSON payload', () => {
    const raw = JSON.stringify({
      format: BACKUP_FORMAT_ID,
      version: BACKUP_FORMAT_VERSION,
      exportedAt: '2026-12-05T08:30:00.000Z',
      includesAudio: true,
      includesApiKeys: false,
      settings: { hostAName: 'カイ', hostBName: 'ミオ', targetDurationMin: 20 },
      episodes: [{ id: 'ep-1', title: 'テスト番組' }],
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
      feedItems: [{ id: 'fi-1', title: '記事1' }],
      watchTargets: [{ id: 'wt-1', label: 'YouTubeCh' }],
      videoDigests: [{ videoId: 'vid-1', summary: '要約' }],
    });

    const parsed = parseAgentCastBackupJson(raw);
    expect(parsed.format).toBe('agentcast-backup');
    expect(parsed.version).toBe(1);
    expect(parsed.includesAudio).toBe(true);
    expect(parsed.includesApiKeys).toBe(false);
    expect(parsed.settings.hostAName).toBe('カイ');
    expect(parsed.episodes).toHaveLength(1);
    expect(parsed.chapterAudio).toHaveLength(1);
    expect(parsed.feedItems).toHaveLength(1);
    expect(parsed.watchTargets).toHaveLength(1);
    expect(parsed.videoDigests).toHaveLength(1);
  });

  it('rejects malformed JSON and unsupported backup formats', () => {
    expect(() => parseAgentCastBackupJson('{bad-json')).toThrow(/JSON/);
    expect(() =>
      parseAgentCastBackupJson(JSON.stringify({ format: 'other', version: 1 }))
    ).toThrow(/未対応/);
    expect(() =>
      parseAgentCastBackupJson(JSON.stringify({ format: BACKUP_FORMAT_ID, version: 99 }))
    ).toThrow(/未対応/);
  });
});
