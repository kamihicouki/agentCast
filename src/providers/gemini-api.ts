import {
  acquirePaidApiSlot,
  isFatalPaidApiError,
  isHardQuotaOrBilling429,
  PaidApiBudgetError,
  recordPaidApi429,
} from '../shared/api-budget-guard';
import { requireDataConsent } from '../shared/data-consent';
import type {
  EpisodeChapter,
  ExtensionSettings,
  FeedItem,
} from '../shared/types';
import { base64ToUint8Array, ensurePlayableAudioBlob, mergeAudioBlobs } from '../shared/wav-utils';
import {
  buildPodcastScriptPrompt,
  parseGeneratedScriptJson,
  type ScriptPromptOptions,
} from './prompt-builder';

const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const RETRYABLE_HTTP_STATUSES = new Set([500, 502, 503, 504]);
const SCRIPT_TIMEOUT_MS = 90_000;
const TEXT_TIMEOUT_MS = 60_000;
const TTS_TIMEOUT_MS = 90_000;
const SCRIPT_FALLBACK_MODEL = 'gemini-2.5-flash';

export interface GeminiRetryOptions {
  timeoutMs?: number;
  maxRetries?: number;
  baseDelayMs?: number;
  onProgress?: (detail: string) => void;
  context?: string;
}

export class GeminiHttpError extends Error {
  status: number;
  rawBody: string;
  retryable: boolean;

  constructor(status: number, rawBody: string, context: string) {
    super(formatFriendlyGeminiError(status, rawBody, context));
    this.name = 'GeminiHttpError';
    this.status = status;
    this.rawBody = rawBody;
    this.retryable = RETRYABLE_HTTP_STATUSES.has(status);
  }
}

export function formatFriendlyGeminiError(status: number, rawBody: string, context: string): string {
  if (status === 503) {
    return `${context}エラー (503): Geminiサーバーが混雑しています。しばらく待ってから再試行するか、「設定」タブで別のモデル（例: gemini-2.5-flash）に変更してお試しください。`;
  }
  if (status === 429) {
    if (isHardQuotaOrBilling429(rawBody)) {
      return `${context}エラー (429): Gemini API の日次利用枠（RPD）または課金クォータ上限に達しました。課金保護のため後続のリクエストを自動停止しました。`;
    }
    return `${context}エラー (429): Gemini API の利用上限（レート制限）に達しました。連打・課金保護のため自動停止しました（1分ほどおいて再試行してください）。`;
  }
  if (status === 401 || status === 403) {
    return `${context}エラー (${status}): Gemini APIキーが無効か権限がありません。「設定」タブでAPIキーをご確認ください。`;
  }
  return `${context}エラー (${status}): ${rawBody.slice(0, 220)}`;
}

function isRetryableNetworkOrTimeoutError(err: unknown): boolean {
  if (err instanceof GeminiHttpError) return err.retryable;
  if (err instanceof Error) {
    if (err.name === 'AbortError' || err.name === 'TimeoutError') return true;
    if (/network|failed to fetch|load failed|timed? out/i.test(err.message)) return true;
  }
  return false;
}

export async function fetchGeminiWithRetry(
  url: string,
  init: RequestInit,
  opts: GeminiRetryOptions = {}
): Promise<Response> {
  const timeoutMs = opts.timeoutMs ?? TEXT_TIMEOUT_MS;
  const maxRetries = opts.maxRetries ?? 2;
  const baseDelayMs = opts.baseDelayMs ?? 2000;
  const context = opts.context || 'Gemini API';

  let lastError: unknown;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      await acquirePaidApiSlot('gemini', context);
      const response = await fetch(url, {
        ...init,
        signal: controller.signal,
      });

      if (response.ok) {
        return response;
      }

      const errBody = await response.text().catch(() => '');
      if (response.status === 429) {
        await recordPaidApi429('gemini', errBody);
      }
      const httpErr = new GeminiHttpError(response.status, errBody, context);
      lastError = httpErr;

      if (!httpErr.retryable || attempt >= maxRetries) {
        throw httpErr;
      }

      const delayMs = baseDelayMs * Math.pow(2, attempt);
      opts.onProgress?.(
        response.status === 503
          ? `Geminiサーバー混雑 (503) のため ${Math.round(delayMs / 1000)}秒後に再試行 (${attempt + 1}/${maxRetries})...`
          : `Gemini応答エラー (${response.status}) のため再試行中 (${attempt + 1}/${maxRetries})...`
      );
      await new Promise((r) => setTimeout(r, delayMs));
    } catch (err) {
      if (err instanceof PaidApiBudgetError) {
        throw err;
      }
      if (err instanceof GeminiHttpError) {
        if (!err.retryable || attempt >= maxRetries) throw err;
        lastError = err;
        continue;
      }

      const isAbort = err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError');
      const wrapped = isAbort
        ? new Error(
            `${context}がタイムアウトしました (${Math.round(timeoutMs / 1000)}秒)。通信状況を確認するか、記事数を減らして再度お試しください。`
          )
        : err;
      lastError = wrapped;

      if (!isRetryableNetworkOrTimeoutError(err) || attempt >= maxRetries) {
        throw wrapped;
      }

      const delayMs = baseDelayMs * Math.pow(2, attempt);
      opts.onProgress?.(
        isAbort
          ? `応答タイムアウトのため再試行中 (${attempt + 1}/${maxRetries})...`
          : `通信エラーのため再試行中 (${attempt + 1}/${maxRetries})...`
      );
      await new Promise((r) => setTimeout(r, delayMs));
    } finally {
      clearTimeout(timer);
    }
  }

  throw lastError instanceof Error ? lastError : new Error(`${context}に失敗しました。`);
}

function extractGeminiResponseText(data: unknown): string {
  const parts = (
    data as {
      candidates?: Array<{
        content?: { parts?: Array<{ text?: string; thought?: boolean }> };
      }>;
    }
  )?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts) || parts.length === 0) return '';
  const nonThought = parts
    .filter((p) => !p?.thought && typeof p?.text === 'string')
    .map((p) => p.text || '')
    .join('');
  if (nonThought.trim()) return nonThought;
  return parts.map((p) => p?.text || '').join('');
}

export async function generateScriptWithGemini(
  items: FeedItem[],
  settings: ExtensionSettings,
  promptOpts?: ScriptPromptOptions,
  retryOpts?: Pick<GeminiRetryOptions, 'timeoutMs' | 'maxRetries' | 'baseDelayMs' | 'onProgress'>
): Promise<{ title: string; subtitle: string; chapters: EpisodeChapter[] }> {
  const apiKey = settings.geminiApiKey.trim();
  if (!apiKey) {
    throw new Error(
      'Gemini APIキーが未設定です。「設定」タブでキーを入力するか、「Webセッション連携モード（APIキー不要）」に切り替えてください。'
    );
  }

  const primaryModel = settings.geminiModel.trim() || 'gemini-flash-latest';
  const candidateModels = [primaryModel];
  if (primaryModel !== SCRIPT_FALLBACK_MODEL) {
    candidateModels.push(SCRIPT_FALLBACK_MODEL);
  }

  const prompt = buildPodcastScriptPrompt(items, settings, promptOpts);
  await requireDataConsent();

  let lastError: unknown;
  for (let i = 0; i < candidateModels.length; i++) {
    const model = candidateModels[i];
    if (i > 0) {
      retryOpts?.onProgress?.(`混雑のため代替モデル (${model}) に切り替えて台本を生成中...`);
    }

    try {
      const response = await fetchGeminiWithRetry(
        `${GEMINI_API_BASE}/${encodeURIComponent(model)}:generateContent`,
        {
          method: 'POST',
          redirect: 'error',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': apiKey,
          },
          body: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: prompt }] }],
            generationConfig: {
              responseMimeType: 'application/json',
              temperature: 0.5,
            },
          }),
        },
        {
          timeoutMs: retryOpts?.timeoutMs ?? SCRIPT_TIMEOUT_MS,
          maxRetries: retryOpts?.maxRetries ?? 2,
          baseDelayMs: retryOpts?.baseDelayMs ?? 2000,
          onProgress: retryOpts?.onProgress,
          context: 'Gemini台本生成',
        }
      );

      const data = await response.json();
      const textOut = extractGeminiResponseText(data);

      if (!textOut) {
        throw new Error('Gemini APIから空のレスポンスが返されました。');
      }

      return parseGeneratedScriptJson(textOut, items, settings);
    } catch (err) {
      lastError = err;
      const canFallback = i + 1 < candidateModels.length && isRetryableNetworkOrTimeoutError(err);
      if (!canFallback) {
        throw err;
      }
    }
  }

  throw lastError instanceof Error ? lastError : new Error('Gemini台本生成に失敗しました。');
}

/**
 * Generic JSON-mode request. `extraParts` lets callers attach e.g.
 * `{ fileData: { fileUri: 'https://www.youtube.com/watch?v=…' } }` for native video understanding.
 */
export async function generateMarkdownWithGemini(
  prompt: string,
  settings: ExtensionSettings,
  onProgress?: (detail: string) => void
): Promise<string> {
  const apiKey = settings.geminiApiKey.trim();
  if (!apiKey) throw new Error('Gemini APIキーが未設定です。');
  const model = settings.geminiModel.trim() || 'gemini-flash-latest';
  await requireDataConsent();
  const response = await fetchGeminiWithRetry(
    `${GEMINI_API_BASE}/${encodeURIComponent(model)}:generateContent`,
    {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: { temperature: 0.35 },
      }),
    },
    {
      timeoutMs: SCRIPT_TIMEOUT_MS,
      maxRetries: 2,
      onProgress,
      context: 'Gemini 技術調査 (Stage 1)',
    }
  );
  const data = await response.json();
  const textOut = extractGeminiResponseText(data);
  if (!textOut) throw new Error('Gemini APIから空の調査レスポンスが返されました。');
  return textOut;
}

export async function generateTextWithGemini(
  prompt: string,
  settings: ExtensionSettings,
  extraParts: Record<string, unknown>[] = []
): Promise<string> {
  const apiKey = settings.geminiApiKey.trim();
  if (!apiKey) throw new Error('Gemini APIキーが未設定です。');
  const model = settings.geminiModel.trim() || 'gemini-flash-latest';
  await requireDataConsent();
  const response = await fetchGeminiWithRetry(
    `${GEMINI_API_BASE}/${encodeURIComponent(model)}:generateContent`,
    {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [...extraParts, { text: prompt }] }],
        generationConfig: { responseMimeType: 'application/json', temperature: 0.3 },
      }),
    },
    {
      timeoutMs: TEXT_TIMEOUT_MS,
      maxRetries: 2,
      context: 'Gemini API',
    }
  );
  const data = await response.json();
  const textOut = extractGeminiResponseText(data);
  if (!textOut) throw new Error('Gemini APIから空のレスポンスが返されました。');
  return textOut;
}

async function requestGeminiTtsModel(
  apiKey: string,
  modelId: string,
  chapter: EpisodeChapter,
  settings: ExtensionSettings,
  retryOpts?: Pick<GeminiRetryOptions, 'timeoutMs' | 'maxRetries' | 'baseDelayMs' | 'onProgress'>
): Promise<{ blob: Blob; durationSec: number; mimeType: string }> {
  const isV38Model = modelId.includes('3.8') || modelId.includes('3.1');

  // Gemini 3.8 TTS uses per-turn parts with speechMetadata.speaker and forbids temperature/systemInstruction.
  // Earlier 2.5 TTS models use speaker-prefixed lines in a single text part.
  const contents = isV38Model
    ? [
        {
          role: 'user',
          parts: chapter.turns.map((turn) => ({
            text: turn.spokenText || turn.text,
            speechMetadata: {
              speaker: turn.speaker,
            },
          })),
        },
      ]
    : [
        {
          role: 'user',
          parts: [
            {
              text: [
                '以下の2人のラジオパーソナリティによる日本語の掛け合いを、自然で親しみやすいトーンで読み上げてください。',
                ...chapter.turns.map((t) => `${t.speaker}: ${t.spokenText || t.text}`),
              ].join('\n'),
            },
          ],
        },
      ];

  const uniqueSpeakers = new Set(chapter.turns.map((t) => t.speaker));
  const useMultiSpeaker = uniqueSpeakers.size >= 2;
  const singleSpeakerVoice = uniqueSpeakers.has('HostB') && !uniqueSpeakers.has('HostA')
    ? settings.hostBVoice || 'Aoede'
    : settings.hostAVoice || 'Puck';

  const speechConfig = useMultiSpeaker
    ? {
        multiSpeakerVoiceConfig: {
          speakerVoiceConfigs: [
            {
              speaker: 'HostA',
              voiceConfig: {
                prebuiltVoiceConfig: {
                  voiceName: settings.hostAVoice || 'Puck',
                },
              },
            },
            {
              speaker: 'HostB',
              voiceConfig: {
                prebuiltVoiceConfig: {
                  voiceName: settings.hostBVoice || 'Aoede',
                },
              },
            },
          ],
        },
      }
    : {
        voiceConfig: {
          prebuiltVoiceConfig: {
            voiceName: singleSpeakerVoice,
          },
        },
      };

  const payload = {
    contents,
    generationConfig: {
      responseModalities: ['AUDIO'],
      speechConfig,
    },
  };

  await requireDataConsent();
  const response = await fetchGeminiWithRetry(
    `${GEMINI_API_BASE}/${encodeURIComponent(modelId)}:generateContent`,
    {
      method: 'POST',
      redirect: 'error',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify(payload),
    },
    {
      timeoutMs: retryOpts?.timeoutMs ?? TTS_TIMEOUT_MS,
      maxRetries: retryOpts?.maxRetries ?? 2,
      baseDelayMs: retryOpts?.baseDelayMs ?? 2000,
      onProgress: retryOpts?.onProgress,
      context: `Gemini TTS (${modelId})`,
    }
  );

  const data = await response.json();
  const inlinePart = data?.candidates?.[0]?.content?.parts?.find(
    (p: { inlineData?: { data?: string; mimeType?: string } }) => p.inlineData?.data
  );

  if (!inlinePart?.inlineData?.data) {
    throw new Error(`Gemini TTS (${modelId}) から音声データが返されませんでした。`);
  }

  const rawBytes = base64ToUint8Array(inlinePart.inlineData.data);
  const mimeType: string = inlinePart.inlineData.mimeType || 'audio/L16;codec=pcm;rate=24000';
  return ensurePlayableAudioBlob(rawBytes, mimeType);
}

export const MAX_GEMINI_TTS_TURNS_PER_CHUNK = 16;
export const MAX_GEMINI_TTS_CHARS_PER_CHUNK = 2200;
export const MAX_GEMINI_TTS_CHUNKS_PER_CHAPTER = 3;

export function splitChapterTurnsForGeminiTts(chapter: EpisodeChapter): EpisodeChapter[] {
  const turns = chapter.turns.filter((t) => (t.spokenText || t.text || '').trim().length > 0);
  if (turns.length === 0) return [];
  const totalChars = turns.reduce((s, t) => s + (t.spokenText || t.text || '').length, 0);
  if (turns.length <= MAX_GEMINI_TTS_TURNS_PER_CHUNK && totalChars <= MAX_GEMINI_TTS_CHARS_PER_CHUNK) {
    return [{ ...chapter, turns }];
  }

  const chunks: EpisodeChapter[] = [];
  let current: EpisodeChapter['turns'] = [];
  let currentChars = 0;

  for (const turn of turns) {
    const turnLen = (turn.spokenText || turn.text || '').length;
    const canStartNewChunk = chunks.length + 1 < MAX_GEMINI_TTS_CHUNKS_PER_CHAPTER;
    if (
      canStartNewChunk &&
      current.length > 0 &&
      (current.length >= MAX_GEMINI_TTS_TURNS_PER_CHUNK ||
        currentChars + turnLen > MAX_GEMINI_TTS_CHARS_PER_CHUNK)
    ) {
      chunks.push({ ...chapter, turns: current });
      current = [];
      currentChars = 0;
    }
    current.push(turn);
    currentChars += turnLen;
  }
  if (current.length > 0) {
    chunks.push({ ...chapter, turns: current });
  }
  return chunks;
}

function canFallbackGeminiTtsModel(err: unknown): boolean {
  if (isFatalPaidApiError(err)) return false;
  if (err instanceof GeminiHttpError) {
    // Only fall back to alternate TTS model if model ID is unavailable (404) or overloaded (5xx)
    return err.status === 404 || err.status >= 500;
  }
  return isRetryableNetworkOrTimeoutError(err);
}

async function synthesizeSingleGeminiTtsChunk(
  apiKey: string,
  chapterChunk: EpisodeChapter,
  settings: ExtensionSettings,
  retryOpts?: Pick<GeminiRetryOptions, 'timeoutMs' | 'maxRetries' | 'baseDelayMs' | 'onProgress'>
): Promise<{ blob: Blob; durationSec: number; mimeType: string }> {
  const primaryModel = settings.geminiTtsModel.trim() || 'gemini-3.8-flash-tts';
  const fallbackModels = ['gemini-3.8-flash-tts', 'gemini-2.5-flash-preview-tts'].filter(
    (m) => m !== primaryModel
  );
  const candidateModels = [primaryModel, ...fallbackModels];

  let lastError: unknown;
  for (let idx = 0; idx < candidateModels.length; idx++) {
    const candidateModel = candidateModels[idx];
    try {
      return await requestGeminiTtsModel(apiKey, candidateModel, chapterChunk, settings, {
        ...retryOpts,
        // Cap TTS retries to 1 (for 503 only) to prevent request multiplication
        maxRetries: retryOpts?.maxRetries ?? 1,
      });
    } catch (err) {
      lastError = err;
      if (idx + 1 >= candidateModels.length || !canFallbackGeminiTtsModel(err)) {
        throw err;
      }
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error('Gemini Multi-Speaker TTSの音声合成に失敗しました。');
}

export async function synthesizeChapterWithGeminiTts(
  chapter: EpisodeChapter,
  settings: ExtensionSettings,
  retryOpts?: Pick<GeminiRetryOptions, 'timeoutMs' | 'maxRetries' | 'baseDelayMs' | 'onProgress'>
): Promise<{ blob: Blob; durationSec: number; mimeType: string }> {
  const apiKey = settings.geminiApiKey.trim();
  if (!apiKey) {
    throw new Error('Gemini TTS用のAPIキーが設定されていません。');
  }

  const chunks = splitChapterTurnsForGeminiTts(chapter);
  if (chunks.length === 0) {
    throw new Error('音声合成対象のセリフが空です。');
  }
  if (chunks.length === 1) {
    return synthesizeSingleGeminiTtsChunk(apiKey, chunks[0], settings, retryOpts);
  }

  const chunkResults: Array<{ blob: Blob; durationSec: number; mimeType: string }> = [];
  for (let i = 0; i < chunks.length; i++) {
    if (i > 0) {
      await new Promise((r) => setTimeout(r, 450));
    }
    retryOpts?.onProgress?.(`パート ${i + 1}/${chunks.length} を音声合成中...`);
    const res = await synthesizeSingleGeminiTtsChunk(apiKey, chunks[i], settings, retryOpts);
    chunkResults.push(res);
  }

  const merged = await mergeAudioBlobs(
    chunkResults.map((r) => ({ blob: r.blob, mimeType: r.mimeType }))
  );
  const totalDurationSec =
    Math.round(
      (chunkResults.reduce((s, r) => s + r.durationSec, 0) +
        Math.max(0, chunkResults.length - 1) * 0.6) *
        10
    ) / 10;

  return {
    blob: merged.blob,
    durationSec: Math.max(1, totalDurationSec),
    mimeType: merged.mimeType,
  };
}
