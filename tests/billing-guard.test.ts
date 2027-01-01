import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  acquirePaidApiSlot,
  isFatalPaidApiError,
  MAX_PAID_CALLS_PER_DAY,
  MAX_PAID_CALLS_PER_MINUTE,
  PaidApiBudgetError,
  resetPaidApiBudgetForTests,
  withPaidApiJobBudget,
} from '../src/shared/api-budget-guard';
import {
  synthesizeChapterWithGeminiTts,
} from '../src/providers/gemini-api';
import { summarizeYouTubeVideo } from '../src/providers/video-digest';
import { DEFAULT_SETTINGS, type EpisodeChapter } from '../src/shared/types';

function makeMockResponse(status: number, body: string): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => body,
    json: async () => JSON.parse(body),
  } as unknown as Response;
}

function makeChapter(index: number, turnCount = 8): EpisodeChapter {
  return {
    id: `ch-${index}`,
    index,
    title: `チャプター ${index + 1}`,
    summary: 'テスト要約',
    durationSec: 180,
    hasAudioBlob: false,
    sourceItems: [],
    turns: Array.from({ length: turnCount }, (_, t) => ({
      id: `t-${index}-${t}`,
      speaker: t % 2 === 0 ? 'HostA' : 'HostB',
      speakerName: t % 2 === 0 ? 'カイ' : 'ミオ',
      text: `セリフ ${t + 1}`,
      spokenText: 'これは40分番組の通常チャプター音声合成テストです。'.repeat(3),
    })),
  };
}

describe('Paid API Billing & 429 Runaway Protection (v0.11.4)', () => {
  beforeEach(async () => {
    await resetPaidApiBudgetForTests();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await resetPaidApiBudgetForTests();
  });

  it('fires exactly 1 HTTP request (never 144!) when a 10-chapter episode hits 429 on Chapter 1', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      makeMockResponse(
        429,
        JSON.stringify({
          error: {
            code: 429,
            message: 'Quota exceeded for metric: generativelanguage.googleapis.com/generate_requests_per_day',
            status: 'RESOURCE_EXHAUSTED',
          },
        })
      )
    );

    const settings = {
      ...DEFAULT_SETTINGS,
      aiMode: 'web_gemini' as const,
      ttsMode: 'gemini_tts' as const,
      geminiApiKey: 'AIzaSyTestBillingGuardKey123456789',
      geminiTtsModel: 'gemini-3.8-flash-tts',
    };

    const chapters = Array.from({ length: 10 }, (_, i) => makeChapter(i, 10));
    let caughtErrors = 0;

    await withPaidApiJobBudget('test-episode-tts', 20, async () => {
      for (const ch of chapters) {
        try {
          await synthesizeChapterWithGeminiTts(ch, settings);
        } catch (err) {
          caughtErrors += 1;
          if (isFatalPaidApiError(err)) {
            break;
          }
        }
      }
    });

    // Zero retries on 429 + zero fallback to 2.5-flash-tts + immediate chapter break = strictly 1 HTTP call!
    expect(caughtErrors).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Even if another caller immediately tries again during cooldown, 0 network calls are sent!
    await expect(synthesizeChapterWithGeminiTts(chapters[1], settings)).rejects.toThrow(
      PaidApiBudgetError
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('enforces per-job hard cap so an unexpected loop can never exceed maxCalls', async () => {
    let executed = 0;
    await expect(
      withPaidApiJobBudget('runaway-loop-test', 4, async () => {
        for (let i = 0; i < 50; i++) {
          await acquirePaidApiSlot('gemini', 'TestLoop', 1_000_000 + i * 10_000);
          executed += 1;
        }
      })
    ).rejects.toThrow(/1ジョブあたりの有料APIリクエスト上限（4回）/);

    expect(executed).toBe(4);
  });

  it('enforces rolling 60-second burst cap (max 10 calls/min)', async () => {
    const t0 = 2_000_000;
    for (let i = 0; i < MAX_PAID_CALLS_PER_MINUTE; i++) {
      await acquirePaidApiSlot('gemini', 'BurstTest', t0 + i * 100);
    }
    await expect(
      acquirePaidApiSlot('gemini', 'BurstOverflow', t0 + 5_000)
    ).rejects.toThrow(/1分間の有料APIリクエスト上限/);
  });

  it('enforces daily hard cap (max 80 calls/day)', async () => {
    const base = new Date(2027, 0, 2, 8, 0, 0).getTime();
    for (let i = 0; i < MAX_PAID_CALLS_PER_DAY; i++) {
      // Spread across minutes so burst cap doesn't fire before daily cap
      await acquirePaidApiSlot('gemini', 'DailyTest', base + i * 15_000);
    }
    await expect(
      acquirePaidApiSlot('gemini', 'DailyOverflow', base + MAX_PAID_CALLS_PER_DAY * 15_000)
    ).rejects.toThrow(/本日の有料APIリクエスト保護上限/);
  });

  it('never attempts paid gemini_video native YouTube ingestion when aiMode is web_gemini', async () => {
    const ytHtml = `<script>var ytInitialPlayerResponse = ${JSON.stringify({
      videoDetails: {
        videoId: 'dQw4w9WgXcQ',
        title: 'Test Tech Video',
        author: 'Tech Ch',
        lengthSeconds: '300',
        shortDescription: '00:00 Intro\n01:00 Deep Dive',
      },
    })};</script>`;

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(makeMockResponse(200, ytHtml));

    const runnerCalls: Array<{ useVideoInput?: boolean }> = [];
    const mockRunner = vi.fn(async (_prompt: string, opts: { useVideoInput?: boolean }) => {
      runnerCalls.push(opts);
      return JSON.stringify({
        oneLiner: 'Web session summary',
        summary: ['point 1'],
        keyPoints: [{ time: '01:00', point: 'Deep Dive' }],
        verdict: 'watch',
        verdictReason: 'relevant',
        relevance: 85,
      });
    });

    await summarizeYouTubeVideo(
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      {
        ...DEFAULT_SETTINGS,
        aiMode: 'web_gemini',
        ttsMode: 'gemini_tts',
        geminiApiKey: 'AIzaSyTtsOnlyKeyShouldNotTriggerVideoInput',
      },
      mockRunner
    );

    expect(runnerCalls.length).toBe(1);
    expect(runnerCalls[0].useVideoInput).toBe(false);
  });
});
