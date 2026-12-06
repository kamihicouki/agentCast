import { describe, expect, it } from 'vitest';
import {
  buildRamsThumbnailSvg,
  extractThumbnailCopy,
  RAMS_THUMBNAIL_TOKENS,
} from '../src/shared/rams-thumbnail';
import type { PodcastEpisode } from '../src/shared/types';

function makeSampleEpisode(overrides: Partial<PodcastEpisode> = {}): PodcastEpisode {
  return {
    id: 'ep-20261204',
    title: '国産LLM「PHOTON」＆RSA暗号解読せず・神戸全国初の空室税可決とSNS年齢制限見送り',
    subtitle: 'OpenAIとAnthropicのRSA暗号検証報告、国産フルスクラッチLLMやGo製WordPress、神戸の空室税可決を解説',
    createdAt: '2026-12-04T12:00:00.000Z',
    providerLabel: 'Gemini',
    ttsEngineLabel: 'Gemini TTS',
    sourceCount: 5,
    totalDurationSec: 1832, // 30:32
    status: 'ready',
    chapters: [
      {
        id: 'ch-0',
        index: 0,
        title: 'オープニング——2026年12月4日金曜午後',
        summary: 'イントロ',
        durationSec: 144,
        hasAudioBlob: true,
        sourceItems: [],
        turns: [],
      },
      {
        id: 'ch-1',
        index: 1,
        title: '国産LLM「PHOTON」とRSA暗号検証報告',
        summary: '詳細',
        durationSec: 420,
        hasAudioBlob: true,
        sourceItems: [],
        turns: [],
      },
    ],
    ...overrides,
  };
}

describe('rams-braun-ui thumbnail generator', () => {
  it('uses canonical rams-braun-ui tokens without pure black or pure white', () => {
    expect(RAMS_THUMBNAIL_TOKENS.width).toBe(1280);
    expect(RAMS_THUMBNAIL_TOKENS.height).toBe(720);
    expect(RAMS_THUMBNAIL_TOKENS.chassisWhite).toBe('#F2EFE9');
    expect(RAMS_THUMBNAIL_TOKENS.charcoal).toBe('#221F1A');
    expect(RAMS_THUMBNAIL_TOKENS.lineGrey).toBe('#BDBAB2');
    expect(RAMS_THUMBNAIL_TOKENS.textSecondary).toBe('#6E6C66');
    expect(RAMS_THUMBNAIL_TOKENS.accentOrange).toBe('#E8501E');
  });

  it('extracts concise headline lines, date/duration, and subline from composite titles', () => {
    const ep = makeSampleEpisode();
    const copy = extractThumbnailCopy(ep);

    expect(copy.brandLabel).toBe('agent cast');
    expect(copy.dateLabel).toBe('2026.12.04');
    expect(copy.durationLabel).toBe('30:32');
    expect(copy.headlineLines).toEqual(['国産LLM「PHOTON」', 'RSA暗号解読せず']);
    expect(copy.subline).toContain('神戸全国初の空室税可決');
  });

  it('strips exclamation marks and falls back to non-opening chapters when title has no secondary segment', () => {
    const ep = makeSampleEpisode({
      title: 'Claude Codeが過去バグ11件を発見!!',
      subtitle: '',
      totalDurationSec: 1964,
    });
    const copy = extractThumbnailCopy(ep);

    expect(copy.headlineLines.join('')).not.toMatch(/[!！]/);
    expect(copy.subline).toContain('国産LLM「PHOTON」');
    expect(copy.subline).not.toContain('オープニング');
  });

  it('always appends an ellipsis when wrapping truncates characters beyond 2 lines while keeping <=2-line titles intact', () => {
    const fitting = extractThumbnailCopy(
      makeSampleEpisode({
        title: '自律型エージェントの安全性検証と運用設計',
      })
    );
    expect(fitting.headlineLines).toHaveLength(2);
    expect(fitting.headlineLines[1].endsWith('…')).toBe(false);

    const overflowing = extractThumbnailCopy(
      makeSampleEpisode({
        title: '自律型エージェントの本番環境への即時全面導入はまだ実施しない方針を発表',
      })
    );
    expect(overflowing.headlineLines).toHaveLength(2);
    expect(overflowing.headlineLines[1].endsWith('…')).toBe(true);
  });

  it('generates a strict rams-braun-ui 1280x720 SVG free of gradients, glows, uppercase UI labels, and bold 600+ weights', () => {
    const ep = makeSampleEpisode();
    const svg = buildRamsThumbnailSvg(ep);

    expect(svg).toContain('viewBox="0 0 1280 720"');
    expect(svg).toContain(`fill="${RAMS_THUMBNAIL_TOKENS.chassisWhite}"`);
    expect(svg).toContain(`stroke="${RAMS_THUMBNAIL_TOKENS.lineGrey}"`);
    expect(svg).toContain('>agent cast<');
    expect(svg).toContain('2026.12.04  30:32');

    // Enforce anti-patterns.md hard prohibitions
    expect(svg).not.toMatch(/linearGradient|radialGradient|<filter|drop-shadow/i);
    expect(svg).not.toMatch(/font-weight="(600|700|800|900|bold)"/i);
    expect(svg).not.toContain('AGENT CAST');
    expect(svg).not.toContain('CHAPTERS');
    expect(svg).not.toContain('#000000');
    expect(svg).not.toContain('#FFFFFF');

    // Exactly one functional accent indicator (#E8501E)
    const accentMatches = svg.match(/#E8501E/g) || [];
    expect(accentMatches.length).toBe(1);
  });

  it('escapes XML special characters safely in SVG output', () => {
    const ep = makeSampleEpisode({
      title: 'A <B> & "C"・D \'E\'',
    });
    const svg = buildRamsThumbnailSvg(ep);
    expect(svg).toContain('&lt;B&gt;');
    expect(svg).toContain('&quot;C&quot;');
    expect(svg).toContain('&apos;E&apos;');
  });
});
