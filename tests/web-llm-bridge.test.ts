// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import {
  evaluateWebSessionPollDecision,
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

  it('ignores Gemini Neon background-task notifications/confirmation overlays outside active chat and keeps hasCompletionUi false without model-response', () => {
    document.body.innerHTML = `
      <bard-sidenav>
        <div class="response-container">
          <message-content>整理が完了しました lineの公開設定ファイルから機密キーを確認する {}</message-content>
          <button aria-label="コピー">content_copy</button>
        </div>
      </bard-sidenav>
      <div class="cdk-overlay-container">
        <div class="cdk-overlay-pane" role="alert">
          <message-content>line-publicの.envを空にしconfig.yamlとSOUL.mdを最小権限構成へ進化しています完了Geminiの応答にこの操作を続行してもよろしいですか? {}</message-content>
          <button aria-label="コピー">content_copy</button>
        </div>
      </div>
      <main>
        <user-query>ラジオ番組台本をJSON形式で作成してください</user-query>
      </main>
    `;

    const state = runDomReadWebSessionState('gemini', 0, '');
    expect(state.ok).toBe(true);
    expect(state.responseText).toBe('');
    expect(state.hasModelResponse).toBe(false);
    expect(state.hasCompletionUi).toBe(false);
  });

  it('does not treat title-only JSON without chapters/turns as hasScriptKeys, but recognizes wrapped podcast.chapters', () => {
    document.body.innerHTML = `
      <main>
        <model-response>
          <message-content class="model-response-text">{"title":"unrelated status card"}</message-content>
        </model-response>
      </main>
    `;
    const titleOnly = runDomReadWebSessionState('gemini', 0, '');
    expect(titleOnly.hasCompleteJson).toBe(true);
    expect(titleOnly.hasScriptKeys).toBe(false);

    const wrapped = JSON.stringify({ podcast: JSON.parse(SAMPLE_SCRIPT_JSON) });
    document.body.innerHTML = `
      <main>
        <model-response>
          <message-content class="model-response-text">${wrapped}</message-content>
        </model-response>
      </main>
    `;
    const wrappedState = runDomReadWebSessionState('gemini', 0, '');
    expect(wrappedState.hasCompleteJson).toBe(true);
    expect(wrappedState.hasScriptKeys).toBe(true);
  });

  it('prevents premature polling exit on unrelated non-script text or pre-navigation home DOM when requireScriptKeys is true', () => {
    // 1. Pre-navigation /app fallback text without <model-response> should be ignored completely
    const preNav = evaluateWebSessionPollDecision({
      provider: 'gemini',
      initialCount: 0,
      requireScriptKeys: true,
      stablePolls: 8,
      elapsedMs: 12_000,
      pollState: {
        ok: true,
        responseText: '整理が完了しました Geminiの応答にこの操作を続行してもよろしいですか? {}',
        hasCompleteJson: true,
        hasScriptKeys: false,
        isGenerating: false,
        hasCompletionUi: false,
        responseCount: 0,
        hasModelResponse: false,
        hasChatPath: false,
      },
    });
    expect(preNav.effectiveText).toBe('');
    expect(preNav.shouldAccept).toBe(false);

    // 2. Unrelated braces without chapters/turns inside a response at 15s must NOT exit early
    const earlyUnrelated = evaluateWebSessionPollDecision({
      provider: 'gemini',
      initialCount: 0,
      requireScriptKeys: true,
      stablePolls: 6,
      elapsedMs: 15_000,
      pollState: {
        ok: true,
        responseText: 'ツール実行中 {}',
        hasCompleteJson: true,
        hasScriptKeys: false,
        isGenerating: false,
        hasCompletionUi: true,
        responseCount: 1,
        hasModelResponse: true,
        hasChatPath: true,
      },
    });
    expect(earlyUnrelated.shouldAccept).toBe(false);

    // 3. Once the real podcast script JSON arrives and stabilizes, it accepts immediately
    const realScript = evaluateWebSessionPollDecision({
      provider: 'gemini',
      initialCount: 0,
      requireScriptKeys: true,
      stablePolls: 1,
      elapsedMs: 45_000,
      pollState: {
        ok: true,
        responseText: SAMPLE_SCRIPT_JSON,
        hasCompleteJson: true,
        hasScriptKeys: true,
        isGenerating: false,
        hasCompletionUi: true,
        responseCount: 1,
        hasModelResponse: true,
        hasChatPath: true,
      },
    });
    expect(realScript.shouldAccept).toBe(true);
    expect(realScript.effectiveText).toBe(SAMPLE_SCRIPT_JSON);
  });

  it('ignores idle .stop-icon children inside Gemini Send/Mic buttons and Neon overlays (regression for false verified=true, gen=true, think=true)', async () => {
    let micClicked = false;
    let sendClicked = false;
    document.body.innerHTML = `
      <main>
        <input-area-v2>
          <rich-textarea>
            <div class="ql-editor ql-blank" contenteditable="true" role="textbox"></div>
          </rich-textarea>
          <button class="send-button" aria-label="音声入力">
            <mat-icon fonticon="mic">mic</mat-icon>
            <span class="stop-icon"></span>
          </button>
        </input-area-v2>
      </main>
      <div class="cdk-overlay-container">
        <div role="alert" data-test-id="background-task-toast">
          <button aria-label="停止"><span class="stop-icon"></span></button>
        </div>
      </div>
    `;

    // 1. State reader on idle /app MUST NOT report gen=true or think=true from idle .stop-icon or Neon toast
    const idleState = runDomReadWebSessionState('gemini', 0, '');
    expect(idleState.ok).toBe(true);
    expect(idleState.isGenerating).toBe(false);
    expect(idleState.isThinking).toBe(false);
    expect(idleState.debugInfo).toContain('gen=false');
    expect(idleState.debugInfo).toContain('think=false');

    // 2. Submit must wait for Mic -> Send flip on input event, never click while in Mic state, and verify honest dispatch
    const editor = document.querySelector<HTMLElement>('.ql-editor')!;
    const btn = document.querySelector<HTMLButtonElement>('button.send-button')!;
    editor.addEventListener('input', () => {
      setTimeout(() => {
        btn.setAttribute('aria-label', 'プロンプトを送信');
        const icon = btn.querySelector('mat-icon')!;
        icon.setAttribute('fonticon', 'send');
        icon.textContent = 'send';
      }, 20);
    });
    btn.addEventListener('click', () => {
      if (btn.getAttribute('aria-label') === '音声入力') {
        micClicked = true;
      } else {
        sendClicked = true;
        editor.textContent = '';
      }
    });

    const submitRes = await runDomSubmitPromptInWebSession('gemini', 'qwen4, gemma4, local llm');
    expect(submitRes.ok).toBe(true);
    expect(micClicked).toBe(false);
    expect(sendClicked).toBe(true);
    expect(editor.classList.contains('ql-blank')).toBe(false);
    expect(submitRes.submitMethod).toBe('button');
    expect(submitRes.submitVerified).toBe(true);
  });

  it('does not falsely report submitVerified=true from .stop-icon inside an idle Send button and escalates to Enter key', async () => {
    let enterKeyDispatched = false;
    document.body.innerHTML = `
      <main>
        <input-area-v2>
          <rich-textarea>
            <div class="ql-editor ql-blank" contenteditable="true" role="textbox"></div>
          </rich-textarea>
          <button class="send-button" aria-label="プロンプトを送信">
            <mat-icon fonticon="send">send</mat-icon>
            <span class="stop-icon"></span>
          </button>
        </input-area-v2>
      </main>
    `;

    const editor = document.querySelector<HTMLElement>('.ql-editor')!;
    editor.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        enterKeyDispatched = true;
        editor.textContent = '';
      }
    });

    const res = await runDomSubmitPromptInWebSession('gemini', 'Enterフォールバック検証プロンプト');
    expect(res.ok).toBe(true);
    expect(enterKeyDispatched).toBe(true);
    expect(res.submitVerified).toBe(true);
  });

  it('prioritizes full Markdown dossier containing requiredSentinel over embedded JSON code blocks', () => {
    document.body.innerHTML = `
      <main>
        <model-response>
          <message-content class="model-response-text">
            <div class="markdown">
              <h1>Technical Dossier: Local LLM</h1>
              <pre><code>{"quantization": "Q4_K_M", "vramGb": 16}</code></pre>
              <p>結論: KVキャッシュ量子化との併用を推奨。</p>
              <p>&lt;&lt;&lt;END_TECHNICAL_DOSSIER&gt;&gt;&gt;</p>
            </div>
          </message-content>
        </model-response>
      </main>
    `;

    const state = runDomReadWebSessionState('gemini', 0, '', '<<<END_TECHNICAL_DOSSIER>>>');
    expect(state.ok).toBe(true);
    expect(state.responseText).toContain('Technical Dossier: Local LLM');
    expect(state.responseText).toContain('<<<END_TECHNICAL_DOSSIER>>>');
  });

  it('prefers pure <pre><code> SceneScript JSON over prose-wrapped model-response when SCENESCRIPT_SENTINEL sits outside <pre>', () => {
    const cleanScriptJson = JSON.stringify({
      schemaVersion: '1.0',
      scenes: [{ sceneId: 'sc-1', type: 'arch_flow' }],
      beats: [{ beatId: 'b-1', chapterId: 'ch-1' }],
    });
    document.body.innerHTML = `
      <main>
        <model-response>
          <message-content class="model-response-text">
            <div class="markdown">
              <p>以下がリクエストされた {"format":"v1"} の SceneScript JSON です：</p>
              <code-block>
                <div class="code-block-header">JSON</div>
                <pre><code>${cleanScriptJson}</code></pre>
              </code-block>
              <p>&lt;&lt;&lt;END_SCENESCRIPT_JSON&gt;&gt;&gt;</p>
            </div>
          </message-content>
        </model-response>
      </main>
    `;

    const state = runDomReadWebSessionState('gemini', 0, '', '<<<END_SCENESCRIPT_JSON>>>');
    expect(state.ok).toBe(true);
    expect(state.hasCompleteJson).toBe(true);
    expect(state.hasScriptKeys).toBe(true);
    expect(state.responseText.startsWith('{')).toBe(true);
    expect(state.responseText).not.toContain('以下がリクエストされた');
    expect(state.responseText).toContain('<<<END_SCENESCRIPT_JSON>>>');
  });

  it('detects hasCompletionUi=true even when Gemini Neon message-actions has hover-only opacity:0 in background tabs', () => {
    document.body.innerHTML = `
      <main>
        <model-response>
          <message-content class="model-response-text">${SAMPLE_SCRIPT_JSON}</message-content>
          <message-actions style="opacity: 0">
            <button aria-label="コピー" style="opacity: 0">content_copy</button>
          </message-actions>
        </model-response>
      </main>
    `;

    const state = runDomReadWebSessionState('gemini', 0, '');
    expect(state.ok).toBe(true);
    expect(state.hasCompletionUi).toBe(true);
    expect(state.responseText.startsWith('{')).toBe(true);
  });

  it('prefers pure <pre><code> JSON over prose-wrapped model-response even without requiredSentinel', () => {
    document.body.innerHTML = `
      <main>
        <model-response>
          <message-content class="model-response-text">
            <div class="markdown">
              <p>リクエストされた台本JSONを作成しました：</p>
              <pre><code>${SAMPLE_SCRIPT_JSON}</code></pre>
            </div>
          </message-content>
        </model-response>
      </main>
    `;

    const state = runDomReadWebSessionState('gemini', 0, '');
    expect(state.ok).toBe(true);
    expect(state.hasCompleteJson).toBe(true);
    expect(state.hasScriptKeys).toBe(true);
    expect(state.responseText.startsWith('{')).toBe(true);
    expect(state.responseText).not.toContain('リクエストされた台本JSON');
  });

  it('never deadlocks on Markdown responses without {} braces when sentinel is omitted and hasCompletionUi is false (pstack skill regression)', () => {
    const markdownNoBraces =
      '# Technical Dossier: pstack skill\n\n## 1. 解決する本質的課題\n- eu-stack -p 12345 でSIGSTOP時間を最小化する設計思想と使い方。';

    const accepted = evaluateWebSessionPollDecision({
      provider: 'gemini',
      initialCount: 0,
      requireScriptKeys: false,
      requiredSentinel: '<<<END_TECHNICAL_DOSSIER>>>',
      stablePolls: 7,
      elapsedMs: 28_000,
      pollState: {
        ok: true,
        responseText: markdownNoBraces,
        hasCompleteJson: false,
        hasScriptKeys: false,
        isGenerating: false,
        hasCompletionUi: false,
        responseCount: 1,
        hasModelResponse: true,
        hasChatPath: true,
      },
    });
    expect(accepted.shouldAccept).toBe(true);
    expect(accepted.effectiveText).toBe(markdownNoBraces);

    // Also escapes stuck false-positive isGenerating=true and unmatched single '{'
    const unmatchedBraceStuckGen = evaluateWebSessionPollDecision({
      provider: 'gemini',
      initialCount: 0,
      requireScriptKeys: false,
      stablePolls: 14,
      elapsedMs: 36_000,
      pollState: {
        ok: true,
        responseText: `${markdownNoBraces}\n実行例: pstack \${TARGET_PID:-1} で全スレッドのバックトレースを安全に採取します。`.repeat(2),
        hasCompleteJson: false,
        hasScriptKeys: false,
        isGenerating: true,
        hasCompletionUi: false,
        responseCount: 1,
        hasModelResponse: true,
        hasChatPath: true,
      },
    });
    expect(unmatchedBraceStuckGen.shouldAccept).toBe(true);
  });

  it('fast-completes valid SceneScript JSON even when optional trailing sentinel was omitted and isGenerating is stuck true', () => {
    const decision = evaluateWebSessionPollDecision({
      provider: 'gemini',
      initialCount: 0,
      requireScriptKeys: true,
      requiredSentinel: '<<<END_SCENESCRIPT_JSON>>>',
      stablePolls: 5,
      elapsedMs: 40_000,
      pollState: {
        ok: true,
        responseText: SAMPLE_SCRIPT_JSON,
        hasCompleteJson: true,
        hasScriptKeys: true,
        isGenerating: true,
        hasCompletionUi: false,
        responseCount: 1,
        hasModelResponse: true,
        hasChatPath: true,
      },
    });
    expect(decision.shouldAccept).toBe(true);
  });

  it('detects active Thinking even when Gemini collapses .thought-content inside <model-thoughts>', () => {
    document.body.innerHTML = `
      <main>
        <user-query>pstack skill の設計思想と使い方</user-query>
        <model-response>
          <model-thoughts>
            <div class="thought-content" style="display: none">Google 検索で一次情報を調査中...</div>
          </model-thoughts>
        </model-response>
      </main>
    `;

    const state = runDomReadWebSessionState('gemini', 0, '');
    expect(state.ok).toBe(true);
    expect(state.responseText).toBe('');
    expect(state.isThinking).toBe(true);
    expect(state.isGenerating).toBe(true);
  });

  it('waits for Quill MutationObserver microtask before firing input event and wakes up gemini-permissions page-bridge without doubling draft (draft=8213 regression)', async () => {
    document.documentElement.setAttribute('data-gg-core-bridge', '3');
    document.documentElement.setAttribute('data-gemini-gravity-active', 'false');
    let wakeupCount = 0;
    const onWakeup = () => {
      wakeupCount += 1;
    };
    window.addEventListener('gemini-gravity:wakeup', onWakeup);

    document.body.innerHTML = `
      <main>
        <input-area-v2>
          <rich-textarea>
            <div class="ql-container">
              <div class="ql-editor ql-blank" contenteditable="true" role="textbox"></div>
            </div>
          </rich-textarea>
          <div class="send-button-container disabled">
            <button class="send-button" aria-label="プロンプトを送信">Send</button>
          </div>
        </input-area-v2>
      </main>
    `;

    const editor = document.querySelector<HTMLElement>('.ql-editor')!;
    const sendWrap = document.querySelector<HTMLElement>('.send-button-container')!;
    const sendBtn = document.querySelector<HTMLButtonElement>('button.send-button')!;

    // Simulate real Quill: internal quillModel only updates asynchronously in MutationObserver microtask!
    let quillInternalModel = '';
    let angularBoundValue = '';
    let sentPayload = '';

    const observer = new MutationObserver(() => {
      quillInternalModel = (editor.textContent || '').trim();
    });
    observer.observe(editor, { childList: true, subtree: true, characterData: true });

    // Simulate real Angular rich-textarea: reads quillInternalModel AT THE MOMENT 'input' fires!
    editor.addEventListener('input', (ev) => {
      const ie = ev as InputEvent;
      expect(ie.inputType).toBe('insertFromPaste');
      angularBoundValue = quillInternalModel;
      if (angularBoundValue.length > 0) {
        sendWrap.classList.remove('disabled');
      }
    });

    sendBtn.addEventListener('click', () => {
      if (sendWrap.classList.contains('disabled') || !angularBoundValue) {
        return; // Ignored when Angular model is empty or wrapper is disabled!
      }
      sentPayload = angularBoundValue;
      editor.replaceChildren();
    });

    const longPrompt = 'あ'.repeat(4106) + '\n' + 'い'.repeat(4106);
    const res = await runDomSubmitPromptInWebSession('gemini', longPrompt);

    observer.disconnect();
    window.removeEventListener('gemini-gravity:wakeup', onWakeup);
    document.documentElement.removeAttribute('data-gg-core-bridge');
    document.documentElement.removeAttribute('data-gemini-gravity-active');
    document.documentElement.removeAttribute('data-gemini-permissions-active');

    expect(res.ok).toBe(true);
    expect(res.submitMethod).toBe('button');
    expect(res.submitVerified).toBe(true);
    expect(wakeupCount).toBeGreaterThan(0);
    expect(sentPayload.length).toBe(8212);
  });
});
