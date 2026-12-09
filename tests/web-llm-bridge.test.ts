// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import {
  runDomReadWebSessionState,
  runDomSubmitPromptInWebSession,
} from '../src/providers/personal-only/web-llm-bridge';
import { parseGeneratedScriptJson } from '../src/providers/prompt-builder';
import { DEFAULT_SETTINGS } from '../src/shared/types';

const SAMPLE_SCRIPT_JSON = JSON.stringify(
  {
    title: 'テスト番組タイトル',
    subtitle: '最新テック動向の要約',
    chapters: [
      {
        title: 'オープニング',
        summary: '挨拶と導入',
        sourceIds: ['src-1'],
        turns: [
          { speaker: 'HostA', text: 'こんにちは！', spokenText: 'こんにちは！' },
          { speaker: 'HostB', text: 'よろしくお願いします！', spokenText: 'よろしくお願いします！' },
        ],
      },
    ],
  },
  null,
  2
);

afterEach(() => {
  document.body.innerHTML = '';
});

describe('Web session DOM submit & state reader (Gemini / ChatGPT)', () => {
  it('extracts complete Gemini JSON even when model-thoughts and trailing empty message-content exist', () => {
    document.body.innerHTML = `
      <main>
        <user-query>ラジオ番組台本をJSON形式で作成してください</user-query>
        <model-response>
          <model-thoughts>
            <message-content>思考プロセス: 構成を検討中...</message-content>
          </model-thoughts>
          <message-content class="model-response-text">
            <div class="markdown"><pre><code>${SAMPLE_SCRIPT_JSON}</code></pre></div>
          </message-content>
          <message-content class="model-response-text"></message-content>
          <message-actions>
            <button aria-label="高評価">thumb_up</button>
            <button aria-label="コピー">content_copy</button>
          </message-actions>
        </model-response>
      </main>
    `;

    const state = runDomReadWebSessionState('gemini', 0, '');
    expect(state.ok).toBe(true);
    expect(state.hasCompleteJson).toBe(true);
    expect(state.isGenerating).toBe(false);
    expect(state.hasCompletionUi).toBe(true);
    expect(JSON.parse(state.responseText).title).toBe('テスト番組タイトル');
  });

  it('does not falsely mark partial streaming JSON as complete when inner turn object closes', () => {
    const partialJson = `{
  "title": "途中までの番組",
  "chapters": [
    {
      "title": "第1章",
      "turns": [
        { "speaker": "HostA", "text": "最初のセリフ", "spokenText": "最初のセリフ" },
        { "speaker": "HostB", "text": "まだ生成中`;

    document.body.innerHTML = `
      <main>
        <model-response>
          <message-content class="model-response-text">${partialJson}</message-content>
        </model-response>
        <button aria-label="回答を停止">停止</button>
      </main>
    `;

    const state = runDomReadWebSessionState('gemini', 0, '');
    expect(state.ok).toBe(true);
    expect(state.hasCompleteJson).toBe(false);
    expect(state.isGenerating).toBe(true);
    expect(state.responseText).toContain('途中までの番組');
  });

  it('still extracts new Gemini JSON even when initialCount was non-zero before submit', () => {
    document.body.innerHTML = `
      <main>
        <model-response>
          <message-content class="model-response-text">${SAMPLE_SCRIPT_JSON}</message-content>
        </model-response>
      </main>
    `;

    const state = runDomReadWebSessionState('gemini', 3, 'こんにちは、今日はどのようなご用件ですか？');
    expect(state.ok).toBe(true);
    expect(state.hasCompleteJson).toBe(true);
    expect(JSON.parse(state.responseText).chapters).toHaveLength(1);
  });

  it('strips code-block headers and extracts fenced JSON cleanly', () => {
    document.body.innerHTML = `
      <main>
        <model-response>
          <message-content>
            <div class="code-block-header"><span>JSON</span><button>コピー</button></div>
            <div class="markdown">\`\`\`json\n${SAMPLE_SCRIPT_JSON}\n\`\`\`</div>
          </message-content>
        </model-response>
      </main>
    `;

    const state = runDomReadWebSessionState('gemini', 0, '');
    expect(state.ok).toBe(true);
    expect(state.hasCompleteJson).toBe(true);
    expect(state.responseText).not.toContain('コピー');
  });

  it('submits prompt into Gemini contenteditable composer and clicks send button', async () => {
    let clicked = false;
    document.body.innerHTML = `
      <main>
        <rich-textarea>
          <div class="ql-editor" contenteditable="true" role="textbox"></div>
        </rich-textarea>
        <button class="send-button" aria-label="プロンプトを送信">Send</button>
      </main>
    `;
    const btn = document.querySelector<HTMLButtonElement>('button.send-button')!;
    btn.addEventListener('click', () => {
      clicked = true;
    });

    const res = await runDomSubmitPromptInWebSession('gemini', 'テストプロンプト本文');
    expect(res.ok).toBe(true);
    expect(clicked).toBe(true);
    expect(document.querySelector('.ql-editor')?.textContent).toBe('テストプロンプト本文');
  });

  it('detects complete JSON even when leading prose contains curly braces', () => {
    document.body.innerHTML = `
      <main>
        <model-response>
          <message-content class="model-response-text">
            フォーマット {v1} で生成しました:\n${SAMPLE_SCRIPT_JSON}
          </message-content>
        </model-response>
      </main>
    `;

    const state = runDomReadWebSessionState('gemini', 0, '');
    expect(state.ok).toBe(true);
    expect(state.hasCompleteJson).toBe(true);
  });

  it('waits for an initially-disabled send button to become enabled and verifies dispatch when composer clears', async () => {
    let clicked = false;
    document.body.innerHTML = `
      <main>
        <rich-textarea>
          <div class="ql-editor" contenteditable="true" role="textbox"></div>
        </rich-textarea>
        <button class="send-button" aria-label="プロンプトを送信" disabled>Send</button>
      </main>
    `;
    const editor = document.querySelector<HTMLElement>('.ql-editor')!;
    const btn = document.querySelector<HTMLButtonElement>('button.send-button')!;
    editor.addEventListener('input', () => {
      setTimeout(() => {
        btn.disabled = false;
      }, 20);
    });
    btn.addEventListener('click', () => {
      clicked = true;
      editor.innerHTML = '';
    });

    const res = await runDomSubmitPromptInWebSession('gemini', '遅延有効化テストプロンプト');
    expect(res.ok).toBe(true);
    expect(clicked).toBe(true);
    expect(res.submitMethod).toBe('button');
    expect(res.submitVerified).toBe(true);
  });

  it('falls back to a visible button containing a Material send icon when class/aria-label changes', async () => {
    let clicked = false;
    document.body.innerHTML = `
      <main>
        <div contenteditable="true" role="textbox"></div>
        <button type="button"><mat-icon>send</mat-icon></button>
      </main>
    `;
    const btn = document.querySelector<HTMLButtonElement>('button')!;
    btn.addEventListener('click', () => {
      clicked = true;
      const uq = document.createElement('user-query');
      uq.textContent = 'アイコンボタン送信テスト';
      document.querySelector('main')!.appendChild(uq);
    });

    const res = await runDomSubmitPromptInWebSession('gemini', 'アイコンボタン送信テスト');
    expect(res.ok).toBe(true);
    expect(clicked).toBe(true);
    expect(res.submitMethod).toBe('button');
    expect(res.submitVerified).toBe(true);
  });

  it('fails fast instead of hanging 90s when no send button exists and Enter does not dispatch', async () => {
    document.body.innerHTML = `
      <main>
        <div class="ql-editor" contenteditable="true" role="textbox"></div>
      </main>
    `;

    const res = await runDomSubmitPromptInWebSession('gemini', '送信ボタン不在テスト');
    expect(res.ok).toBe(false);
    expect(res.submitMethod).toBe('enter');
    expect(res.submitVerified).toBe(false);
    expect(res.error).toContain('送信ボタンが見つからず');
  });

  it('reports isThinking and isGenerating while Gemini model-thoughts is active with empty answer text', () => {
    document.body.innerHTML = `
      <main>
        <user-query>60分番組の台本を作成してください</user-query>
        <model-response>
          <model-thoughts>
            <div class="thought-content">16ソースから構成とチャプターを設計しています...</div>
          </model-thoughts>
        </model-response>
      </main>
    `;

    const state = runDomReadWebSessionState('gemini', 0, '');
    expect(state.ok).toBe(true);
    expect(state.responseText).toBe('');
    expect(state.isThinking).toBe(true);
    expect(state.isGenerating).toBe(true);
    expect(state.debugInfo).toContain('think=true');
  });

  it('ignores stray pre>code JSON outside model-response and reports hasScriptKeys accurately', () => {
    document.body.innerHTML = `
      <main>
        <div class="sidebar-widget"><pre><code>{"unrelated": true}</code></pre></div>
      </main>
    `;
    const emptyState = runDomReadWebSessionState('gemini', 0, '');
    expect(emptyState.responseText).toBe('');
    expect(emptyState.hasScriptKeys).toBe(false);

    document.body.innerHTML = `
      <main>
        <model-response>
          <message-content class="model-response-text">${SAMPLE_SCRIPT_JSON}</message-content>
        </model-response>
      </main>
    `;
    const scriptState = runDomReadWebSessionState('gemini', 0, '');
    expect(scriptState.hasCompleteJson).toBe(true);
    expect(scriptState.hasScriptKeys).toBe(true);
  });

  it('unwraps 1-level nested script JSON and includes diagnostic keys/preview when chapters are missing', () => {
    const wrapped = JSON.stringify({
      podcast: JSON.parse(SAMPLE_SCRIPT_JSON),
    });
    const parsed = parseGeneratedScriptJson(wrapped, [], DEFAULT_SETTINGS);
    expect(parsed.title).toBe('テスト番組タイトル');
    expect(parsed.chapters).toHaveLength(1);

    expect(() =>
      parseGeneratedScriptJson('{"status":"ok","note":"no chapters here"}', [], DEFAULT_SETTINGS)
    ).toThrow(/keys: status, note/);
  });

  it('inserts multi-line prompts as separate <p> elements without triggering premature Enter submit', async () => {
    let clickedText = '';
    document.body.innerHTML = `
      <main>
        <rich-textarea>
          <div class="ql-editor" contenteditable="true" role="textbox"></div>
        </rich-textarea>
        <button class="send-button" aria-label="プロンプトを送信">Send</button>
      </main>
    `;
    const editor = document.querySelector<HTMLElement>('.ql-editor')!;
    const btn = document.querySelector<HTMLButtonElement>('button.send-button')!;
    btn.addEventListener('click', () => {
      clickedText = Array.from(editor.querySelectorAll('p')).map((p) => p.textContent).join('\n');
      editor.replaceChildren();
    });

    const multi = '1行目のシステム指示\n2行目のルール\n\n4行目のデータ';
    const res = await runDomSubmitPromptInWebSession('gemini', multi);
    expect(res.ok).toBe(true);
    expect(res.submitVerified).toBe(true);
    expect(clickedText).toBe(multi);
  });
});
