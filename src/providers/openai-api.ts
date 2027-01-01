import { acquirePaidApiSlot, recordPaidApi429 } from '../shared/api-budget-guard';
import { requireDataConsent } from '../shared/data-consent';
import type {
  EpisodeChapter,
  ExtensionSettings,
  FeedItem,
} from '../shared/types';
import { ensurePlayableAudioBlob } from '../shared/wav-utils';
import {
  buildPodcastScriptPrompt,
  parseGeneratedScriptJson,
  type ScriptPromptOptions,
} from './prompt-builder';

export async function generateScriptWithOpenAI(
  items: FeedItem[],
  settings: ExtensionSettings,
  promptOpts?: ScriptPromptOptions
): Promise<{ title: string; subtitle: string; chapters: EpisodeChapter[] }> {
  const apiKey = settings.openaiApiKey.trim();
  if (!apiKey) {
    throw new Error(
      'OpenAI APIキーが未設定です。「設定」タブでキーを入力するか、「Webセッション連携モード（ChatGPT Plus/Pro）」を選択してください。'
    );
  }

  const model = settings.openaiModel.trim() || 'gpt-4o-mini';
  const prompt = buildPodcastScriptPrompt(items, settings, promptOpts);

  await requireDataConsent();
  await acquirePaidApiSlot('openai', 'OpenAI API');
  const response = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    redirect: 'error',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      store: false,
      response_format: { type: 'json_object' },
      temperature: 0.5,
      messages: [
        {
          role: 'system',
          content: 'あなたはJSONのみを出力する日本語ポッドキャスト番組構成AIです。',
        },
        {
          role: 'user',
          content: prompt,
        },
      ],
    }),
  });

  if (!response.ok) {
    const errText = await response.text();
    if (response.status === 429) await recordPaidApi429('openai', errText);
    throw new Error(`OpenAI台本生成エラー (${response.status}): ${errText.slice(0, 220)}`);
  }

  const data = await response.json();
  const content: string = data?.choices?.[0]?.message?.content || '';
  if (!content) {
    throw new Error('OpenAI APIから空のレスポンスが返されました。');
  }

  return parseGeneratedScriptJson(content, items, settings);
}

export async function generateMarkdownWithOpenAI(
  prompt: string,
  settings: ExtensionSettings
): Promise<string> {
  const apiKey = settings.openaiApiKey.trim();
  if (!apiKey) throw new Error('OpenAI APIキーが未設定です。');
  await requireDataConsent();
  await acquirePaidApiSlot('openai', 'OpenAI API');
  const response = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    redirect: 'error',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model: settings.openaiModel.trim() || 'gpt-4o-mini',
      store: false,
      temperature: 0.35,
      messages: [
        { role: 'system', content: 'あなたはシニアエンジニア向けの技術調査アナリストです。' },
        { role: 'user', content: prompt },
      ],
    }),
  });
  if (!response.ok) {
    const errText = await response.text();
    if (response.status === 429) await recordPaidApi429('openai', errText);
    throw new Error(`OpenAI 技術調査エラー (${response.status}): ${errText.slice(0, 200)}`);
  }
  const data = await response.json();
  const content: string = data?.choices?.[0]?.message?.content || '';
  if (!content) throw new Error('OpenAI APIから空の調査レスポンスが返されました。');
  return content;
}

export async function generateTextWithOpenAI(
  prompt: string,
  settings: ExtensionSettings
): Promise<string> {
  const apiKey = settings.openaiApiKey.trim();
  if (!apiKey) throw new Error('OpenAI APIキーが未設定です。');
  await requireDataConsent();
  await acquirePaidApiSlot('openai', 'OpenAI API');
  const response = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    redirect: 'error',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model: settings.openaiModel.trim() || 'gpt-4o-mini',
      store: false,
      response_format: { type: 'json_object' },
      temperature: 0.3,
      messages: [
        { role: 'system', content: 'あなたはJSONのみを出力する日本語アシスタントです。' },
        { role: 'user', content: prompt },
      ],
    }),
  });
  if (!response.ok) {
    const errText = await response.text();
    if (response.status === 429) await recordPaidApi429('openai', errText);
    throw new Error(`OpenAI APIエラー (${response.status}): ${errText.slice(0, 200)}`);
  }
  const data = await response.json();
  const content: string = data?.choices?.[0]?.message?.content || '';
  if (!content) throw new Error('OpenAI APIから空のレスポンスが返されました。');
  return content;
}

export async function synthesizeChapterWithOpenAITts(
  chapter: EpisodeChapter,
  settings: ExtensionSettings
): Promise<{ blob: Blob; durationSec: number; mimeType: string }> {
  const apiKey = settings.openaiApiKey.trim();
  if (!apiKey) {
    throw new Error('OpenAI TTS用のAPIキーが設定されていません。');
  }

  const mp3Chunks: Uint8Array[] = [];
  let totalBytes = 0;

  const ttsModel = settings.openaiTtsModel?.trim() || 'tts-1';

  // Merge consecutive same-speaker turns (up to 3500 chars) to minimize paid TTS calls
  const mergedTurns: Array<{ speaker: 'HostA' | 'HostB'; text: string }> = [];
  for (const turn of chapter.turns) {
    const text = (turn.spokenText || turn.text || '').trim();
    if (!text) continue;
    const prev = mergedTurns[mergedTurns.length - 1];
    if (prev && prev.speaker === turn.speaker && prev.text.length + 1 + text.length <= 3500) {
      prev.text = `${prev.text} ${text}`;
    } else {
      mergedTurns.push({ speaker: turn.speaker, text });
    }
  }

  for (const turn of mergedTurns) {
    const voice = turn.speaker === 'HostA' ? 'onyx' : 'nova';
    await requireDataConsent();
    await acquirePaidApiSlot('openai', `OpenAI TTS (${ttsModel})`);
    const res = await fetch('https://api.openai.com/v1/audio/speech', {
      method: 'POST',
      redirect: 'error',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: ttsModel,
        voice,
        response_format: 'mp3',
        input: turn.text,
      }),
    });

    if (!res.ok) {
      const errText = await res.text();
      if (res.status === 429) {
        await recordPaidApi429('openai', errText);
      }
      throw new Error(`OpenAI TTSエラー (${res.status}): ${errText.slice(0, 180)}`);
    }

    const buf = new Uint8Array(await res.arrayBuffer());
    mp3Chunks.push(buf);
    totalBytes += buf.byteLength;
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of mp3Chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return ensurePlayableAudioBlob(combined, 'audio/mpeg');
}
