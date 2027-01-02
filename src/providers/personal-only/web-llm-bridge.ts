import type {
  EpisodeChapter,
  ExtensionSettings,
  FeedItem,
} from '../../shared/types';
import {
  buildPodcastScriptPrompt,
  parseGeneratedScriptJson,
  type ScriptPromptOptions,
} from '../prompt-builder';

export const AGENTCAST_NOTEBOOK_NAME = 'agentcast';

export interface WebSessionPromptOptions {
  /** When provider is 'gemini', ensure this notebook exists and add the generated chat to it. */
  notebookName?: string;
  /** When true, fast-completion requires podcast/video script keys ("chapters"/"turns" or "scenes"/"beats"). */
  requireScriptKeys?: boolean;
  /** Optional end-of-output sentinel token (e.g. <<<END_TECHNICAL_DOSSIER>>>) required for fast completion. */
  requiredSentinel?: string;
  /** Optional progress callback invoked from the Service Worker polling loop. */
  onProgress?: (detail: string) => void;
}

export interface WebSessionSubmitResult {
  ok: boolean;
  error?: string;
  initialCount: number;
  initialLastText: string;
  /** How the prompt was dispatched ('button' click vs 'enter' key fallback). */
  submitMethod?: 'button' | 'enter';
  /** True if post-submit DOM or URL change confirmed that the prompt was actually sent. */
  submitVerified?: boolean;
}

export interface WebSessionPollState {
  ok: boolean;
  error?: string;
  responseText: string;
  hasCompleteJson: boolean;
  /** True when the parsed JSON contains expected podcast script keys ("chapters" or "turns"). */
  hasScriptKeys?: boolean;
  isGenerating: boolean;
  /** True when a reasoning/thinking block is active before final answer text starts streaming. */
  isThinking?: boolean;
  hasCompletionUi: boolean;
  responseCount: number;
  /** True when an actual assistant response container (<model-response> / assistant turn) exists in the active chat. */
  hasModelResponse?: boolean;
  /** True when the tab URL has navigated to a specific chat thread (/app/<id> or /c/<id>). */
  hasChatPath?: boolean;
  /** Length of unsent text remaining in the composer input, used to detect unsubmitted drafts. */
  composerDraftLength?: number;
  /** Compact diagnostic snapshot for actionable timeout error messages. */
  debugInfo?: string;
}

export interface GeminiNotebookCurrentChatResult {
  ok: boolean;
  notebookName: string;
  createdNotebook: boolean;
  status: 'added' | 'already' | 'failed';
  chatId?: string;
  error?: string;
}

export interface GeminiNotebookOrganizeResult {
  ok: boolean;
  notebookName: string;
  createdNotebook: boolean;
  totalScanned: number;
  addedCount: number;
  alreadyCount: number;
  skippedCount: number;
  failedCount: number;
  error?: string;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Pure helper (also duplicated inside injected DOM scripts) that identifies
 * whether a Gemini conversation belongs to an agentCast podcast script.
 */
export function isAgentCastScriptText(text: string): boolean {
  if (!text) return false;
  if (
    text.includes('ポッドキャスト番組の構成作家') ||
    text.includes('ユーザーのフォロー中SNS・購読サイトから集めた未読アイテム一覧') ||
    text.includes('ラジオ番組台本をJSON形式で作成してください')
  ) {
    return true;
  }
  if (
    text.includes('agentCast Deep Dive') ||
    (text.includes('"scenes"') && text.includes('"beats"') && text.includes('"schemaVersion"'))
  ) {
    return true;
  }
  return (
    text.includes('"chapters"') &&
    text.includes('"turns"') &&
    (text.includes('"HostA"') || text.includes('"spokenText"') || text.includes('"sourceIds"'))
  );
}

export function extractGeminiChatIdFromUrl(url?: string): string {
  if (!url) return '';
  const m = url.match(/\/(?:u\/\d+\/)?(?:app|c)\/([a-zA-Z0-9_-]+)/);
  return m?.[1] || '';
}

async function waitForTabComplete(tabId: number, timeoutMs = 20000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const tab = await chrome.tabs.get(tabId);
    if (tab.status === 'complete') return;
    await sleep(400);
  }
}

/**
 * Injected once into a signed-in chatgpt.com or gemini.google.com tab (main personal branch only).
 * Verifies sign-in state, snapshots existing response count/text, enters the prompt, and clicks Send.
 * Exported for jsdom unit testing.
 */
export async function runDomSubmitPromptInWebSession(
  provider: 'chatgpt' | 'gemini',
  promptText: string
): Promise<WebSessionSubmitResult> {
  try {
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const isJsdom = typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent || '');
    const d = (ms: number) => (isJsdom ? Math.min(ms, 15) : ms);
    const providerName = provider === 'chatgpt' ? 'ChatGPT' : 'Gemini';

    const submitNonChatSelector =
      'bard-sidenav, side-navigation-content, [data-test-id="side-nav-container"], nav, aside, header, .cdk-overlay-container, .cdk-overlay-pane, [role="dialog"], [role="alertdialog"], [role="alert"], [role="status"], [role="menu"], snack-bar-container, simple-snack-bar, mat-snack-bar-container, [data-test-id*="notification"], [data-test-id*="toast"], [data-test-id*="banner"], [data-test-id*="background-task"], [data-test-id*="confirmation"]';

    // Cooperate with Gemini Gravity / gemini-permissions page-bridge.js (v4.19.8+ / v4.21+) so background
    // /app tabs keep requestAnimationFrame, ResizeObserver, IntersectionObserver & Angular Zone.js alive.
    const emitGeminiBackgroundWakeup = () => {
      if (provider !== 'gemini') return;
      try {
        document.documentElement?.setAttribute('data-gemini-gravity-active', 'true');
        document.documentElement?.setAttribute('data-gemini-permissions-active', 'true');
        if (typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
          window.dispatchEvent(new CustomEvent('gemini-gravity:wakeup'));
          window.dispatchEvent(new CustomEvent('gemini-permissions:wakeup'));
        }
      } catch {
        // Ignore
      }
    };
    emitGeminiBackgroundWakeup();

    const isTrulyForegroundFocused = (): boolean => {
      if (isJsdom) return false;
      if (document.visibilityState !== 'visible') return false;
      if (document.documentElement?.hasAttribute('data-gg-core-bridge')) {
        if (typeof document.hasFocus === 'function' && !document.hasFocus()) return false;
      }
      return true;
    };

    const isVisible = (el: Element | null): el is HTMLElement => {
      if (!(el instanceof HTMLElement) || el.isConnected === false) return false;
      if (el.getAttribute('aria-hidden') === 'true') return false;
      if (el.classList.contains('hidden') || el.classList.contains('ng-hide')) return false;
      if (el.closest('[hidden], [inert], [aria-hidden="true"], .hidden, .ng-hide')) return false;
      const style = window.getComputedStyle(el);
      if (
        style.display === 'none' ||
        style.visibility === 'hidden' ||
        style.visibility === 'collapse' ||
        Number.parseFloat(style.opacity || '1') <= 0.05
      ) {
        return false;
      }
      if (isTrulyForegroundFocused()) {
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) return false;
      }
      return true;
    };

    const isStopNodeStrictlyVisible = (el: Element | null): el is HTMLElement => {
      if (!isVisible(el)) return false;
      if ((el as HTMLButtonElement).disabled === true || el.matches?.(':disabled')) return false;
      if (el.getAttribute('aria-disabled') === 'true') return false;
      if (el.closest(`[aria-disabled="true"], ${submitNonChatSelector}`)) return false;
      if (
        isTrulyForegroundFocused() &&
        typeof (el as HTMLElement & { checkVisibility?: (opts?: Record<string, boolean>) => boolean })
          .checkVisibility === 'function'
      ) {
        const ok = (
          el as HTMLElement & { checkVisibility: (opts?: Record<string, boolean>) => boolean }
        ).checkVisibility({ visibilityProperty: true, opacityProperty: true });
        if (!ok) return false;
      }
      return true;
    };

    const getButtonCombinedLabel = (btn: Element): string => {
      const aria = String(btn.getAttribute('aria-label') || '').trim();
      const tooltip = String(
        btn.getAttribute('mattooltip') || btn.getAttribute('title') || ''
      ).trim();
      return `${aria} ${tooltip}`.trim();
    };

    const isNonStopActionLabel = (btn: Element): boolean => {
      const combined = getButtonCombinedLabel(btn);
      return /(?:送信|send|submit|音声|マイク|microphone|\bmic\b|voice|live)/i.test(combined);
    };

    const isStopButtonState = (btn: Element | null): boolean => {
      if (!btn) return false;
      if (isNonStopActionLabel(btn)) return false;
      const combined = getButtonCombinedLabel(btn);
      if (
        /(?:回答を停止|生成を停止|ストリーミングを停止|stop\s*(?:response|generating|streaming)|^停止$|^stop$)/i.test(
          combined
        )
      ) {
        return true;
      }
      if (btn.classList.contains('stop-button') || btn.classList.contains('stop')) return true;
      if (btn.matches?.('button.stop-button, button.send-button.stop, button.stop')) return true;
      return false;
    };

    const isMicOrVoiceButtonState = (btn: Element | null): boolean => {
      if (!btn) return false;
      const combined = getButtonCombinedLabel(btn);
      if (
        /(?:音声|マイク|microphone|\bmic\b|voice|live)/i.test(combined) &&
        !/(?:送信|send|submit)/i.test(combined)
      ) {
        return true;
      }
      const iconEl = btn.querySelector('mat-icon[fonticon], mat-icon, .mat-icon, .google-symbols');
      const iconName = String(
        iconEl?.getAttribute('fonticon') || iconEl?.textContent || ''
      )
        .trim()
        .toLowerCase();
      if (/^(?:mic|mic_none|keyboard_voice|graphic_eq|hearing|speech_to_text)$/.test(iconName)) {
        return true;
      }
      return false;
    };

    const isButtonDisabled = (btn: HTMLButtonElement | null): boolean => {
      if (!btn) return true;
      if (btn.disabled === true || btn.matches?.(':disabled')) return true;
      if (String(btn.getAttribute('aria-disabled') || '').toLowerCase() === 'true') return true;
      if (
        btn.classList.contains('disabled') ||
        btn.classList.contains('mat-mdc-button-disabled') ||
        Boolean(btn.closest('[aria-disabled="true"], .send-button-container.disabled, .disabled'))
      ) {
        return true;
      }
      return false;
    };

    // Detect sign-in state
    const href = window.location.href.toLowerCase();
    if (
      href.includes('/auth/login') ||
      href.includes('accounts.google.com') ||
      document.querySelector('a[href*="/auth/login"], button[data-testid="login-button"]')
    ) {
      return {
        ok: false,
        error: `${providerName} にブラウザでログインしてから再実行してください。`,
        initialCount: 0,
        initialLastText: '',
      };
    }

    // Wait up to 10s for composer input to mount
    const inputSelectors =
      provider === 'chatgpt'
        ? ['#prompt-textarea', 'div[contenteditable="true"][id="prompt-textarea"]', 'textarea']
        : [
            'rich-textarea .ql-editor[contenteditable="true"]',
            '.ql-editor[contenteditable="true"]',
            'rich-textarea div[contenteditable="true"]',
            'div[contenteditable="true"][role="textbox"]',
            'textarea',
          ];

    let composer: HTMLElement | null = null;
    for (let i = 0; i < 25; i++) {
      let fallbackHidden: HTMLElement | null = null;
      for (const sel of inputSelectors) {
        const els = Array.from(document.querySelectorAll<HTMLElement>(sel)).filter(
          (el) => provider !== 'gemini' || !el.closest(submitNonChatSelector)
        );
        for (const el of els) {
          if (isVisible(el)) {
            composer = el;
            break;
          }
          if (!fallbackHidden) fallbackHidden = el;
        }
        if (composer) break;
      }
      if (!composer && fallbackHidden && i >= 4) {
        composer = fallbackHidden;
      }
      if (composer) break;
      await wait(d(400));
    }

    if (!composer) {
      return {
        ok: false,
        error: `${providerName} の入力欄が見つかりませんでした（ログイン状態をご確認ください）。`,
        initialCount: 0,
        initialLastText: '',
      };
    }

    const containerSelector =
      provider === 'chatgpt'
        ? '[data-message-author-role="assistant"]'
        : 'model-response, message-content, .model-response-text';
    const userTurnSelector =
      provider === 'chatgpt'
        ? '[data-message-author-role="user"]'
        : 'user-query, .query-text, [data-test-id*="user-query"]';

    const submitChatRoot: ParentNode =
      provider === 'gemini'
        ? document.querySelector('main, chat-window, #chat-history, infinite-scroller.chat-history') ||
          document
        : document;
    const existingNodes = Array.from(
      submitChatRoot.querySelectorAll<HTMLElement>(containerSelector)
    ).filter((el) => provider !== 'gemini' || !el.closest(submitNonChatSelector));
    const initialCount = existingNodes.length;
    const initialLastText =
      existingNodes.length > 0
        ? (existingNodes[existingNodes.length - 1]?.textContent || '').trim().slice(0, 400)
        : '';
    const initialUserCount = document.querySelectorAll(userTurnSelector).length;
    const initialUrl = window.location.href;

    const getComposerLength = (el: HTMLElement): number => {
      if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) {
        return el.value.replace(/\u200B/g, '').trim().length;
      }
      return (el.textContent || '').replace(/\u200B/g, '').trim().length;
    };

    const placeCaretAtEnd = (el: HTMLElement) => {
      try {
        if (
          typeof window.getSelection === 'function' &&
          typeof document.createRange === 'function'
        ) {
          const sel = window.getSelection();
          const range = document.createRange();
          range.selectNodeContents(el);
          range.collapse(false);
          sel?.removeAllRanges();
          sel?.addRange(range);
        }
      } catch {
        // Ignore selection quirks
      }
    };

    const emitComposerInputSignals = (el: HTMLElement, normalized: string) => {
      el.classList.remove('ql-blank');
      placeCaretAtEnd(el);
      emitGeminiBackgroundWakeup();

      // Never dispatch cancelable beforeinput(insertText) or synthetic ClipboardEvent('paste') on non-empty Quill:
      // in unfocused tabs Quill's paste/beforeinput handler appends or corrupts Delta.
      // Instead, after Quill's MutationObserver microtask has ingested the <p> nodes, emit insertFromPaste input + change + keyup
      // (matching gemini-permissions origin/main writeMultilinePromptToGeminiComposer & agentCast origin/main).
      try {
        el.dispatchEvent(
          new InputEvent('input', {
            bubbles: true,
            composed: true,
            cancelable: false,
            inputType: 'insertFromPaste',
            data: normalized,
          })
        );
      } catch {
        el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      }
      el.dispatchEvent(new Event('change', { bubbles: true }));
      try {
        el.dispatchEvent(
          new KeyboardEvent('keyup', {
            key: ' ',
            code: 'Space',
            bubbles: true,
            composed: true,
          })
        );
      } catch {
        // Ignore
      }
    };

    const setComposerText = async (el: HTMLElement, text: string): Promise<void> => {
      const normalized = text.replace(/\r\n/g, '\n');
      try {
        el.focus();
      } catch {
        // Ignore
      }
      if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) {
        const proto =
          el instanceof HTMLTextAreaElement
            ? HTMLTextAreaElement.prototype
            : HTMLInputElement.prototype;
        const nativeSetter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (nativeSetter) {
          nativeSetter.call(el, normalized);
        } else {
          el.value = normalized;
        }
        el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return;
      }

      // Trusted-Types-safe Quill / ProseMirror / Angular rich-textarea hydration:
      // 1. Replace children with <p> per line (never innerHTML or multiline execCommand).
      // 2. Yield microtask + short tick so Quill's MutationObserver ingests the DOM into Quill's internal Delta BEFORE input fires!
      const lines = normalized.split('\n');
      const frag = document.createDocumentFragment();
      for (const line of lines) {
        const p = document.createElement('p');
        if (line.length === 0) {
          p.appendChild(document.createElement('br'));
        } else {
          p.appendChild(document.createTextNode(line));
        }
        frag.appendChild(p);
      }
      if (typeof el.replaceChildren === 'function') {
        el.replaceChildren(frag);
      } else {
        while (el.firstChild) el.removeChild(el.firstChild);
        el.appendChild(frag);
      }

      // Flush Quill MutationObserver microtask & Angular Zone tick before notifying Angular's input listener
      await Promise.resolve();
      await wait(d(40));

      // In real browser (non-jsdom), perform a 1-space native Blink edit + delete backspace nudge at end caret
      // so Quill emits a genuine 'user'-source text-change without changing text or inserting newlines.
      if (!isJsdom && typeof document.execCommand === 'function') {
        try {
          el.focus();
          placeCaretAtEnd(el);
          if (document.execCommand('insertText', false, ' ')) {
            document.execCommand('delete', false);
          }
        } catch {
          // Ignore if execCommand is restricted
        }
      }

      emitComposerInputSignals(el, normalized);
    };

    const findEnabledSendButton = (): HTMLButtonElement | null => {
      const sendSelectors =
        provider === 'chatgpt'
          ? [
              'button[data-testid="send-button"]',
              'button[aria-label*="Send" i]',
              'button[aria-label*="送信"]',
            ]
          : [
              'button[aria-label*="プロンプトを送信"]',
              'button[aria-label*="Send message" i]',
              'button[data-test-id="send-button"]',
              'button.send-button',
              'button[aria-label*="Send" i]',
              'button[aria-label*="送信"]',
              'button[mattooltip*="送信"]',
              'button[data-test-id*="send"]',
              'button.submit',
            ];

      const scopes: ParentNode[] =
        provider === 'gemini'
          ? ([
              document.querySelector('input-area-v2'),
              document.querySelector('.input-area-container'),
              document.querySelector('main, [role="main"], chat-window'),
              document,
            ].filter(Boolean) as ParentNode[])
          : [document];

      const isEnabledSendBtn = (btn: HTMLButtonElement): boolean => {
        if (provider === 'gemini' && btn.closest(submitNonChatSelector)) return false;
        if (isButtonDisabled(btn)) return false;
        if (isStopButtonState(btn)) return false;
        if (isMicOrVoiceButtonState(btn)) return false;
        return isVisible(btn);
      };

      for (const scope of scopes) {
        for (const sel of sendSelectors) {
          const btns = Array.from(scope.querySelectorAll<HTMLButtonElement>(sel));
          for (const btn of btns) {
            if (isEnabledSendBtn(btn)) return btn;
          }
        }
      }

      // Fallback: locate visible button containing a Material/Google Symbols "send" icon
      if (provider === 'gemini') {
        for (const scope of scopes) {
          const buttons = Array.from(scope.querySelectorAll<HTMLButtonElement>('button'));
          for (const btn of buttons) {
            if (!isEnabledSendBtn(btn)) continue;
            const icon = btn.querySelector('mat-icon, .mat-icon, .google-symbols');
            const iconTxt = String(icon?.getAttribute('fonticon') || icon?.textContent || '')
              .trim()
              .toLowerCase();
            if (iconTxt === 'send' || iconTxt === 'arrow_upward') {
              return btn;
            }
          }
        }
      }
      return null;
    };

    const hasStopButtonVisible = (): boolean => {
      if (provider === 'chatgpt') {
        return Array.from(
          document.querySelectorAll(
            'button[data-testid="stop-button"], button[aria-label*="Stop" i], button[aria-label*="停止"]'
          )
        ).some((el) => isStopNodeStrictlyVisible(el) && !isNonStopActionLabel(el));
      }

      const scopes = ([
        document.querySelector('input-area-v2'),
        document.querySelector('.input-area-container'),
        document.querySelector('main, [role="main"], chat-window'),
      ].filter(Boolean) as ParentNode[]);
      const searchRoots: ParentNode[] = scopes.length > 0 ? scopes : [document];

      const explicitStopBtnSel =
        'button[aria-label*="回答を停止"], button[aria-label*="生成を停止"], button[aria-label*="Stop response" i], button[aria-label*="停止"], button[aria-label*="Stop" i], button[mattooltip*="停止"], button[mattooltip*="Stop" i], button.stop-button, button.send-button.stop, button.stop';
      const stopIconSel =
        'mat-icon[fonticon="stop_circle"], mat-icon[fonticon="stop"], .stop-icon';

      for (const scope of searchRoots) {
        const stopBtns = Array.from(scope.querySelectorAll<HTMLButtonElement>(explicitStopBtnSel));
        for (const btn of stopBtns) {
          if (
            isStopNodeStrictlyVisible(btn) &&
            !isButtonDisabled(btn) &&
            isStopButtonState(btn)
          ) {
            return true;
          }
        }

        const icons = Array.from(scope.querySelectorAll(stopIconSel));
        for (const icon of icons) {
          if (!isStopNodeStrictlyVisible(icon)) continue;
          const btn = icon.closest('button');
          if (!btn || !isStopNodeStrictlyVisible(btn) || isButtonDisabled(btn)) continue;
          if (isNonStopActionLabel(btn) || isMicOrVoiceButtonState(btn)) continue;
          const aria = getButtonCombinedLabel(btn);
          if (isStopButtonState(btn) || !aria) {
            return true;
          }
        }
      }
      return false;
    };

    const triggerRealisticClick = (btn: HTMLButtonElement) => {
      const init: MouseEventInit = {
        bubbles: true,
        cancelable: true,
        composed: true,
        view: window,
        button: 0,
        buttons: 1,
      };
      try {
        if (typeof PointerEvent === 'function') {
          btn.dispatchEvent(
            new PointerEvent('pointerdown', { ...init, pointerId: 1, isPrimary: true })
          );
        }
        btn.dispatchEvent(new MouseEvent('mousedown', init));
        if (typeof PointerEvent === 'function') {
          btn.dispatchEvent(
            new PointerEvent('pointerup', { ...init, buttons: 0, pointerId: 1, isPrimary: true })
          );
        }
        btn.dispatchEvent(new MouseEvent('mouseup', { ...init, buttons: 0 }));
      } catch {
        // Fall back to standard click
      }
      btn.click();
    };

    const dispatchComposerEnter = (el: HTMLElement, ctrlOrMeta = false) => {
      try {
        el.focus();
      } catch {
        // Ignore
      }
      placeCaretAtEnd(el);
      const init: KeyboardEventInit = {
        key: 'Enter',
        code: 'Enter',
        keyCode: 13,
        which: 13,
        bubbles: true,
        cancelable: true,
        composed: true,
        ctrlKey: ctrlOrMeta,
        metaKey: ctrlOrMeta,
      };
      el.dispatchEvent(new KeyboardEvent('keydown', init));
      el.dispatchEvent(new KeyboardEvent('keypress', init));
      el.dispatchEvent(new KeyboardEvent('keyup', init));
    };

    const wasStopVisibleBeforeSubmit = hasStopButtonVisible();

    const checkSubmitDispatched = (submittedLen: number): boolean => {
      if (window.location.href !== initialUrl) return true;
      if (document.querySelectorAll(userTurnSelector).length > initialUserCount) return true;
      const nowNodes = Array.from(
        submitChatRoot.querySelectorAll<HTMLElement>(containerSelector)
      ).filter((el) => provider !== 'gemini' || !el.closest(submitNonChatSelector));
      if (nowNodes.length > initialCount) return true;
      const currentLen = getComposerLength(composer!);
      if (submittedLen > 0 && currentLen <= Math.min(20, Math.floor(submittedLen * 0.25))) {
        return true;
      }
      if (
        !wasStopVisibleBeforeSubmit &&
        hasStopButtonVisible() &&
        (submittedLen === 0 || currentLen < Math.floor(submittedLen * 0.8))
      ) {
        return true;
      }
      return false;
    };

    await setComposerText(composer, promptText);
    const normalizedPrompt = promptText.replace(/\r\n/g, '\n');
    let submittedLen = getComposerLength(composer);

    // Wait up to 4s for Angular/Quill/React change detection to flip Mic/disabled -> active Send button
    let sendBtn: HTMLButtonElement | null = null;
    for (let i = 0; i < 16; i++) {
      if (i % 2 === 0) emitGeminiBackgroundWakeup();
      sendBtn = findEnabledSendButton();
      if (sendBtn) break;
      if (i === 5 && provider === 'gemini') {
        emitComposerInputSignals(composer, normalizedPrompt);
        submittedLen = getComposerLength(composer) || submittedLen;
      }
      await wait(d(200));
      sendBtn = findEnabledSendButton();
      if (sendBtn) break;
    }

    let submitMethod: 'button' | 'enter' = 'enter';
    if (sendBtn) {
      submitMethod = 'button';
      triggerRealisticClick(sendBtn);
    } else {
      dispatchComposerEnter(composer, false);
    }

    let submitVerified = false;
    for (let i = 0; i < 8; i++) {
      await wait(d(250));
      if (checkSubmitDispatched(submittedLen)) {
        submitVerified = true;
        break;
      }
    }

    const isComposerStillUnsent = () =>
      submittedLen > 0 && getComposerLength(composer!) >= Math.floor(submittedLen * 0.8);

    // Strategy 2: Re-sync composer signals, pulse background wakeup, and perform direct .click() if still unsent
    if (!submitVerified && (submitMethod === 'enter' || isComposerStillUnsent())) {
      emitComposerInputSignals(composer, normalizedPrompt);
      await wait(d(80));
      const retryBtn = findEnabledSendButton();
      if (retryBtn) {
        submitMethod = 'button';
        retryBtn.click();
        for (let i = 0; i < 5; i++) {
          await wait(d(250));
          if (checkSubmitDispatched(submittedLen)) {
            submitVerified = true;
            break;
          }
        }
      }
    }

    // Strategy 3: Native Enter key inside Quill/ProseMirror editor if button click was ignored in background tab
    if (!submitVerified && isComposerStillUnsent()) {
      dispatchComposerEnter(composer, false);
      for (let i = 0; i < 5; i++) {
        await wait(d(250));
        if (checkSubmitDispatched(submittedLen)) {
          submitVerified = true;
          break;
        }
      }
    }

    // Strategy 4: Ctrl/Meta+Enter fallback if still unsent
    if (!submitVerified && (submitMethod === 'enter' || isComposerStillUnsent())) {
      dispatchComposerEnter(composer, provider === 'gemini');
      for (let i = 0; i < 4; i++) {
        await wait(d(250));
        if (checkSubmitDispatched(submittedLen)) {
          submitVerified = true;
          break;
        }
      }
    }

    // If no send button was ever found AND no DOM/URL dispatch signal appeared, fail fast instead of hanging
    if (submitMethod === 'enter' && !submitVerified) {
      return {
        ok: false,
        error: `${providerName} の送信ボタンが見つからず、プロンプトを送信できませんでした（UI変更または入力未反映の可能性があります）。`,
        initialCount,
        initialLastText,
        submitMethod,
        submitVerified: false,
      };
    }

    return {
      ok: true,
      initialCount,
      initialLastText,
      submitMethod,
      submitVerified,
    };
  } catch (err) {
    return {
      ok: false,
      error: `Webセッション送信DOM処理で例外が発生しました: ${err instanceof Error ? err.message : String(err)}`,
      initialCount: 0,
      initialLastText: '',
    };
  }
}

/**
 * Synchronous DOM snapshot reader invoked repeatedly from the Service Worker polling loop.
 * Avoids background-tab setTimeout throttling and long-pending executeScript calls, and robustly
 * extracts Gemini/ChatGPT responses even when thinking panels, idle .stop-icon children inside
 * Send/Mic buttons, or Neon overlays are present in the DOM.
 * Exported for jsdom unit testing.
 */
export function runDomReadWebSessionState(
  provider: 'chatgpt' | 'gemini',
  initialCount: number,
  initialLastText: string,
  requiredSentinel = ''
): WebSessionPollState {
  try {
    const isJsdom = typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent || '');

    const href = window.location.href.toLowerCase();
    if (
      href.includes('/auth/login') ||
      href.includes('accounts.google.com') ||
      document.querySelector('a[href*="/auth/login"], button[data-testid="login-button"]')
    ) {
      return {
        ok: false,
        error: `${provider === 'chatgpt' ? 'ChatGPT' : 'Gemini'} のログインが切れました。再ログインしてからお試しください。`,
        responseText: '',
        hasCompleteJson: false,
        isGenerating: false,
        hasCompletionUi: false,
        responseCount: 0,
      };
    }

    const nonChatChromeSelector = [
      'bard-sidenav',
      'side-navigation-content',
      '[data-test-id="side-nav-container"]',
      'nav',
      'aside',
      'header',
      '.cdk-overlay-container',
      '.cdk-overlay-pane',
      '[role="dialog"]',
      '[role="alertdialog"]',
      '[role="alert"]',
      '[role="status"]',
      '[role="menu"]',
      'snack-bar-container',
      'simple-snack-bar',
      'mat-snack-bar-container',
      '[data-test-id*="notification"]',
      '[data-test-id*="toast"]',
      '[data-test-id*="banner"]',
      '[data-test-id*="background-task"]',
      '[data-test-id*="confirmation"]',
    ].join(', ');

    if (provider === 'gemini') {
      try {
        document.documentElement?.setAttribute('data-gemini-gravity-active', 'true');
        document.documentElement?.setAttribute('data-gemini-permissions-active', 'true');
        if (typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
          window.dispatchEvent(new CustomEvent('gemini-gravity:wakeup'));
          window.dispatchEvent(new CustomEvent('gemini-permissions:wakeup'));
        }
      } catch {
        // Ignore
      }
    }

    const isTrulyForegroundFocused = (): boolean => {
      if (isJsdom) return false;
      if (document.visibilityState !== 'visible') return false;
      if (document.documentElement?.hasAttribute('data-gg-core-bridge')) {
        if (typeof document.hasFocus === 'function' && !document.hasFocus()) return false;
      }
      return true;
    };

    const isVisible = (el: Element | null): boolean => {
      if (!(el instanceof HTMLElement) || el.isConnected === false) return false;
      if (el.getAttribute('aria-hidden') === 'true') return false;
      if (el.classList.contains('hidden') || el.classList.contains('ng-hide')) return false;
      if (el.closest('[hidden], [inert], [aria-hidden="true"], .hidden, .ng-hide')) return false;
      const style = window.getComputedStyle(el);
      if (
        style.display === 'none' ||
        style.visibility === 'hidden' ||
        style.visibility === 'collapse' ||
        Number.parseFloat(style.opacity || '1') <= 0.05
      ) {
        return false;
      }
      if (isTrulyForegroundFocused()) {
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) return false;
      }
      return true;
    };

    const isStopNodeStrictlyVisible = (el: Element | null): el is HTMLElement => {
      if (!isVisible(el)) return false;
      const htmlEl = el as HTMLElement;
      if ((htmlEl as HTMLButtonElement).disabled === true || htmlEl.matches?.(':disabled')) {
        return false;
      }
      if (htmlEl.getAttribute('aria-disabled') === 'true') return false;
      if (htmlEl.closest(`[aria-disabled="true"], ${nonChatChromeSelector}`)) return false;
      if (
        isTrulyForegroundFocused() &&
        typeof (htmlEl as HTMLElement & { checkVisibility?: (opts?: Record<string, boolean>) => boolean })
          .checkVisibility === 'function'
      ) {
        const ok = (
          htmlEl as HTMLElement & { checkVisibility: (opts?: Record<string, boolean>) => boolean }
        ).checkVisibility({ visibilityProperty: true, opacityProperty: true });
        if (!ok) return false;
      }
      return true;
    };

    const getButtonCombinedLabel = (btn: Element): string => {
      const aria = String(btn.getAttribute('aria-label') || '').trim();
      const tooltip = String(
        btn.getAttribute('mattooltip') || btn.getAttribute('title') || ''
      ).trim();
      return `${aria} ${tooltip}`.trim();
    };

    const isNonStopActionLabel = (btn: Element): boolean => {
      const combined = getButtonCombinedLabel(btn);
      return /(?:送信|send|submit|音声|マイク|microphone|\bmic\b|voice|live)/i.test(combined);
    };

    const isStopButtonState = (btn: Element | null): boolean => {
      if (!btn) return false;
      if (isNonStopActionLabel(btn)) return false;
      const combined = getButtonCombinedLabel(btn);
      if (
        /(?:回答を停止|生成を停止|ストリーミングを停止|stop\s*(?:response|generating|streaming)|^停止$|^stop$)/i.test(
          combined
        )
      ) {
        return true;
      }
      if (btn.classList.contains('stop-button') || btn.classList.contains('stop')) return true;
      if (btn.matches?.('button.stop-button, button.send-button.stop, button.stop')) return true;
      return false;
    };

    const isMicOrVoiceButtonState = (btn: Element | null): boolean => {
      if (!btn) return false;
      const combined = getButtonCombinedLabel(btn);
      if (
        /(?:音声|マイク|microphone|\bmic\b|voice|live)/i.test(combined) &&
        !/(?:送信|send|submit)/i.test(combined)
      ) {
        return true;
      }
      const iconEl = btn.querySelector('mat-icon[fonticon], mat-icon, .mat-icon, .google-symbols');
      const iconName = String(
        iconEl?.getAttribute('fonticon') || iconEl?.textContent || ''
      )
        .trim()
        .toLowerCase();
      if (/^(?:mic|mic_none|keyboard_voice|graphic_eq|hearing|speech_to_text)$/.test(iconName)) {
        return true;
      }
      return false;
    };

    const isButtonDisabled = (btn: Element | null): boolean => {
      if (!btn) return true;
      if ((btn as HTMLButtonElement).disabled === true || btn.matches?.(':disabled')) return true;
      if (String(btn.getAttribute('aria-disabled') || '').toLowerCase() === 'true') return true;
      if (
        btn.classList.contains('disabled') ||
        btn.classList.contains('mat-mdc-button-disabled')
      ) {
        return true;
      }
      return false;
    };

    const analyzeJson = (raw: string): { complete: boolean; hasScriptKeys: boolean } => {
      if (!raw || !raw.includes('{') || !raw.includes('}')) {
        return { complete: false, hasScriptKeys: false };
      }

      const tryParseObject = (
        candidate: string
      ): { complete: boolean; hasScriptKeys: boolean } | null => {
        try {
          const parsed = JSON.parse(candidate);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            const obj = parsed as Record<string, unknown>;
            const wrapperKeys = [
              'podcast',
              'script',
              'episode',
              'sceneScript',
              'scene_script',
              'data',
              'result',
              'output',
              'response',
            ];
            const hasWrappedScript = wrapperKeys.some((k) => {
              const inner = obj[k];
              if (!inner || typeof inner !== 'object' || Array.isArray(inner)) return false;
              const rec = inner as Record<string, unknown>;
              return (
                Array.isArray(rec.chapters) ||
                (Array.isArray(rec.scenes) && Array.isArray(rec.beats))
              );
            });
            const hasScriptKeys =
              Array.isArray(obj.chapters) ||
              Array.isArray(obj.turns) ||
              (Array.isArray(obj.scenes) && Array.isArray(obj.beats)) ||
              hasWrappedScript;
            return { complete: true, hasScriptKeys };
          }
        } catch {
          // Not valid JSON yet
        }
        return null;
      };

      let fallbackComplete: { complete: boolean; hasScriptKeys: boolean } | null = null;

      // 1. Check markdown ```json ... ``` blocks first (keep scanning until hasScriptKeys === true)
      const fenceRegex = /```(?:json)?\s*([\s\S]*?)```/gi;
      let fenceMatch: RegExpExecArray | null;
      while ((fenceMatch = fenceRegex.exec(raw)) !== null) {
        const res = tryParseObject(fenceMatch[1].trim());
        if (res) {
          if (res.hasScriptKeys) return res;
          if (!fallbackComplete) fallbackComplete = res;
        }
      }

      // 2. Scan for balanced top-level JSON objects (do not early-exit on a small leading `{...}` without script keys)
      let searchFrom = 0;
      let attempts = 0;
      while (attempts < 24) {
        const startBrace = raw.indexOf('{', searchFrom);
        if (startBrace < 0) break;
        attempts++;

        let depth = 0;
        let inString = false;
        let escaped = false;
        let matchedEnd = -1;
        for (let i = startBrace; i < raw.length; i++) {
          const ch = raw[i];
          if (inString) {
            if (escaped) {
              escaped = false;
            } else if (ch === '\\') {
              escaped = true;
            } else if (ch === '"') {
              inString = false;
            }
            continue;
          }
          if (ch === '"') {
            inString = true;
          } else if (ch === '{') {
            depth++;
          } else if (ch === '}') {
            depth--;
            if (depth === 0) {
              matchedEnd = i;
              break;
            }
          }
        }

        if (matchedEnd > startBrace) {
          const slice = raw.slice(startBrace, matchedEnd + 1);
          const res = tryParseObject(slice);
          if (res) {
            if (res.hasScriptKeys) return res;
            if (!fallbackComplete) fallbackComplete = res;
          }
          searchFrom = matchedEnd + 1;
        } else {
          break;
        }
      }

      return fallbackComplete || { complete: false, hasScriptKeys: false };
    };

    const skipInsideSelector = [
      'user-query',
      '.query-text',
      '[data-test-id*="user-query"]',
      'model-thoughts',
      '.thoughts-container',
      '.thought-content',
      '[data-test-id*="thought"]',
      '.thinking-container',
      nonChatChromeSelector,
    ].join(', ');

    const extractCleanText = (node: Element): string => {
      const clone = node.cloneNode(true) as Element;
      const stripSelectors = [
        'model-thoughts',
        '.thoughts-container',
        '.thought-content',
        '[data-test-id*="thought"]',
        '.thinking-container',
        'message-actions',
        '.response-footer',
        '.actions-container',
        '.code-block-decoration',
        '.code-block-header',
        '[role="dialog"]',
        '[role="alertdialog"]',
        '[role="alert"]',
        '[role="status"]',
        '[data-test-id*="confirmation"]',
        '[data-test-id*="notification"]',
        '[data-test-id*="toast"]',
        '[data-test-id*="banner"]',
        'button',
      ];
      for (const sel of stripSelectors) {
        clone.querySelectorAll(sel).forEach((el) => el.remove());
      }
      return (clone.textContent || '').trim();
    };

    const candidates: string[] = [];
    const seenTexts = new Set<string>();
    const pushCandidate = (txt: string) => {
      const trimmed = txt.trim();
      if (!trimmed) return;
      if (seenTexts.has(trimmed)) return;
      seenTexts.add(trimmed);
      candidates.push(trimmed);
    };

    let responseCount = 0;
    let hasModelResponse = false;
    let latestResponseContainer: Element | null = null;
    const chatRoot: ParentNode =
      provider === 'gemini'
        ? document.querySelector('main, chat-window, #chat-history, infinite-scroller.chat-history') ||
          document
        : document;

    if (provider === 'chatgpt') {
      const nodes = Array.from(document.querySelectorAll('[data-message-author-role="assistant"]'));
      responseCount = nodes.length;
      hasModelResponse = nodes.length > 0;
      latestResponseContainer = nodes[nodes.length - 1] || null;
      for (let i = nodes.length - 1; i >= 0; i--) {
        const node = nodes[i];
        const turnText = (node.textContent || '').trim();
        const turnHasSentinel = Boolean(requiredSentinel && turnText.includes(requiredSentinel));
        const codeBlocks = Array.from(node.querySelectorAll('pre code'));
        for (let j = codeBlocks.length - 1; j >= 0; j--) {
          const codeTxt = (codeBlocks[j].textContent || '').trim();
          if (turnHasSentinel && codeTxt && !codeTxt.includes(requiredSentinel)) {
            const cInfo = analyzeJson(codeTxt);
            if (cInfo.complete && cInfo.hasScriptKeys) {
              pushCandidate(`${codeTxt}\n${requiredSentinel}`);
            }
          }
          pushCandidate(codeTxt);
        }
        pushCandidate(turnText);
      }
    } else {
      const modelResponses = Array.from(chatRoot.querySelectorAll('model-response')).filter(
        (el) => !el.closest(nonChatChromeSelector)
      );
      const allLegacy = Array.from(
        chatRoot.querySelectorAll('model-response, message-content, .model-response-text')
      ).filter((el) => !el.closest(nonChatChromeSelector));
      responseCount = allLegacy.length;
      hasModelResponse = modelResponses.length > 0;
      latestResponseContainer = modelResponses[modelResponses.length - 1] || null;

      for (let i = modelResponses.length - 1; i >= 0; i--) {
        const mr = modelResponses[i];
        const mrClean = extractCleanText(mr);
        const mrHasSentinel = Boolean(requiredSentinel && mrClean.includes(requiredSentinel));
        const codeBlocks = Array.from(mr.querySelectorAll('pre code, code-block code'));
        for (let j = codeBlocks.length - 1; j >= 0; j--) {
          if (codeBlocks[j].closest(skipInsideSelector)) continue;
          const codeTxt = (codeBlocks[j].textContent || '').trim();
          // If Gemini placed SCENESCRIPT_SENTINEL right after </pre></code>, attach sentinel to pure script JSON code block
          // so clean <pre><code> JSON wins over prose-contaminated <model-response>.textContent (without hijacking Stage 1 Markdown!)
          if (mrHasSentinel && codeTxt && !codeTxt.includes(requiredSentinel)) {
            const cInfo = analyzeJson(codeTxt);
            if (cInfo.complete && cInfo.hasScriptKeys) {
              pushCandidate(`${codeTxt}\n${requiredSentinel}`);
            }
          }
          pushCandidate(codeTxt);
        }
        const msgContents = Array.from(
          mr.querySelectorAll('message-content, .model-response-text, .markdown')
        );
        for (let j = msgContents.length - 1; j >= 0; j--) {
          if (msgContents[j].closest(skipInsideSelector)) continue;
          pushCandidate(extractCleanText(msgContents[j]));
        }
        pushCandidate(mrClean);
      }

      if (modelResponses.length === 0) {
        const fallbackNodes = Array.from(
          chatRoot.querySelectorAll(
            'message-content, .model-response-text, structured-content-container, response-container'
          )
        );
        for (let i = fallbackNodes.length - 1; i >= 0; i--) {
          const node = fallbackNodes[i];
          if (node.closest(skipInsideSelector)) continue;
          pushCandidate(extractCleanText(node));
        }
      }
    }

    const filteredCandidates = candidates.filter((txt) => {
      if (
        responseCount <= initialCount &&
        initialLastText &&
        txt.slice(0, 400) === initialLastText
      ) {
        return false;
      }
      return true;
    });

    // Pick best candidate:
    // 0a) Pure JSON code block with script keys + requiredSentinel (Stage 2 clean <pre><code> JSON)
    // 0b) Full text containing requiredSentinel (Stage 1 Markdown Dossier)
    // 1) Complete parseable JSON with podcast/SceneScript keys
    // 2) Complete parseable JSON object
    // 3) Streaming JSON fragment or longest prose when sentinel requested
    // 4) Latest non-empty response text
    let bestText = '';
    let bestComplete = false;
    let bestHasScriptKeys = false;
    let bestScore = -1;

    for (const txt of filteredCandidates) {
      const strippedForJsonCheck = requiredSentinel
        ? txt.split(requiredSentinel).join('').trim()
        : txt.trim();
      const info = analyzeJson(strippedForJsonCheck);
      let score = 1;
      if (requiredSentinel && txt.includes(requiredSentinel)) {
        const isPureScriptJson =
          info.complete && info.hasScriptKeys && strippedForJsonCheck.startsWith('{');
        score = (isPureScriptJson ? 550 : 500) + Math.min(txt.length, 500000) / 1000000;
      } else if (requiredSentinel && !info.hasScriptKeys) {
        // While streaming a Markdown dossier before the sentinel arrives, prefer longer full-message text over tiny embedded JSON snippets
        score = 150 + Math.min(txt.length, 500000) / 1000000;
      } else if (info.complete && info.hasScriptKeys) {
        const isPureJson =
          strippedForJsonCheck.startsWith('{') && strippedForJsonCheck.endsWith('}');
        score = (isPureJson ? 450 : 400) + Math.min(txt.length, 500000) / 1000000;
      } else if (info.complete) {
        score = 300 + Math.min(txt.length, 500000) / 1000000;
      } else if (txt.includes('{') && txt.includes('"')) {
        score = 200 + Math.min(txt.length, 500000) / 1000000;
      } else {
        score = 100;
      }
      if (score > bestScore) {
        bestScore = score;
        bestText = txt;
        bestComplete = info.complete;
        bestHasScriptKeys = info.hasScriptKeys;
      }
    }

    // Strictly detect active generation without false-positives from idle .stop-icon children inside Send/Mic buttons or Neon overlays
    let isGenerating = false;
    if (provider === 'chatgpt') {
      const stopEls = document.querySelectorAll(
        'button[data-testid="stop-button"], button[aria-label*="Stop" i], button[aria-label*="停止"]'
      );
      for (const el of Array.from(stopEls)) {
        if (isStopNodeStrictlyVisible(el) && !isNonStopActionLabel(el)) {
          isGenerating = true;
          break;
        }
      }
    } else {
      const scopes = ([
        document.querySelector('input-area-v2'),
        document.querySelector('.input-area-container'),
        document.querySelector('main, [role="main"], chat-window'),
      ].filter(Boolean) as ParentNode[]);
      const searchRoots: ParentNode[] = scopes.length > 0 ? scopes : [document];

      const explicitStopBtnSel =
        'button[aria-label*="回答を停止"], button[aria-label*="生成を停止"], button[aria-label*="Stop response" i], button[aria-label*="停止"], button[aria-label*="Stop" i], button[mattooltip*="停止"], button[mattooltip*="Stop" i], button.stop-button, button.send-button.stop, button.stop';
      const stopIconSel =
        'mat-icon[fonticon="stop_circle"], mat-icon[fonticon="stop"], .stop-icon';

      for (const scope of searchRoots) {
        for (const btn of Array.from(scope.querySelectorAll(explicitStopBtnSel))) {
          if (
            isStopNodeStrictlyVisible(btn) &&
            !isButtonDisabled(btn) &&
            isStopButtonState(btn)
          ) {
            isGenerating = true;
            break;
          }
        }
        if (isGenerating) break;

        for (const icon of Array.from(scope.querySelectorAll(stopIconSel))) {
          if (!isStopNodeStrictlyVisible(icon)) continue;
          const btn = icon.closest('button');
          if (!btn || !isStopNodeStrictlyVisible(btn) || isButtonDisabled(btn)) continue;
          if (isNonStopActionLabel(btn) || isMicOrVoiceButtonState(btn)) continue;
          const aria = getButtonCombinedLabel(btn);
          if (isStopButtonState(btn) || !aria) {
            isGenerating = true;
            break;
          }
        }
        if (isGenerating) break;

        for (const btn of Array.from(scope.querySelectorAll('button'))) {
          if (!isStopNodeStrictlyVisible(btn) || isButtonDisabled(btn)) continue;
          if (isNonStopActionLabel(btn) || isMicOrVoiceButtonState(btn)) continue;
          const icon = btn.querySelector('mat-icon, .mat-icon, .google-symbols');
          const iconTxt = String(icon?.getAttribute('fonticon') || icon?.textContent || '')
            .trim()
            .toLowerCase();
          if (iconTxt === 'stop' || iconTxt === 'stop_circle') {
            isGenerating = true;
            break;
          }
        }
        if (isGenerating) break;
      }

      if (!isGenerating && latestResponseContainer) {
        const busy = latestResponseContainer.querySelector(
          '[aria-busy="true"], .streaming, bard-avatar[aria-busy="true"], mat-progress-spinner, mat-progress-bar, [role="progressbar"]'
        );
        if (busy && isStopNodeStrictlyVisible(busy)) {
          isGenerating = true;
        }
      }
    }

    let hasCompletionUi = false;
    if (provider === 'chatgpt') {
      const actionEls = document.querySelectorAll(
        'button[data-testid="copy-turn-action-button"], button[data-testid="good-response-turn-action-button"]'
      );
      for (const el of Array.from(actionEls)) {
        if (isVisible(el)) {
          hasCompletionUi = true;
          break;
        }
      }
    } else if (latestResponseContainer) {
      // Gemini Neon keeps message-actions at opacity: 0 until mouse :hover in background tabs.
      // Check DOM presence excluding display:none / visibility:hidden / [hidden] / [aria-hidden="true"].
      const isActionUiMounted = (el: Element | null): boolean => {
        if (!(el instanceof HTMLElement) || el.isConnected === false) return false;
        if (el.getAttribute('aria-hidden') === 'true') return false;
        if (el.classList.contains('hidden') || el.classList.contains('ng-hide')) return false;
        if (el.closest('[hidden], [inert], [aria-hidden="true"], .hidden, .ng-hide')) return false;
        const style = window.getComputedStyle(el);
        return (
          style.display !== 'none' &&
          style.visibility !== 'hidden' &&
          style.visibility !== 'collapse'
        );
      };
      const completionSelectors = [
        'message-actions button',
        '.response-footer button',
        'button[aria-label*="コピー"]',
        'button[aria-label*="Copy" i]',
        'button[aria-label*="高評価"]',
        'button[aria-label*="Good response" i]',
        'button[aria-label*="低評価"]',
        'button[aria-label*="Bad response" i]',
        'button[data-test-id*="copy"]',
        'button[data-test-id*="thumb"]',
      ];
      for (const sel of completionSelectors) {
        const els = Array.from(latestResponseContainer.querySelectorAll(sel));
        if (els.some((el) => isActionUiMounted(el))) {
          hasCompletionUi = true;
          break;
        }
      }
    }

    let isThinking = false;
    if (provider === 'gemini') {
      const thoughtNodes = Array.from(
        chatRoot.querySelectorAll(
          'model-thoughts, thoughts-header, .thoughts-container, .thought-content, [data-test-id*="thought"], .thinking-container'
        )
      ).filter((el) => !el.closest(nonChatChromeSelector));
      // Even when Gemini collapses .thought-content accordion (display:none) in background tabs,
      // a mounted <model-thoughts> inside latestResponseContainer with no answer text yet means Thinking is active.
      const hasActiveThought = thoughtNodes.some((el) => {
        const txt = (el.textContent || '').trim();
        if (txt.length > 0 && isVisible(el)) return true;
        if (
          latestResponseContainer &&
          latestResponseContainer.contains(el) &&
          el.tagName.toLowerCase() === 'model-thoughts'
        ) {
          return true;
        }
        return false;
      });
      if (hasActiveThought && !bestText && !hasCompletionUi) {
        isThinking = true;
        isGenerating = true;
      }
    }
    if (!isThinking && isGenerating && !bestText) {
      isThinking = true;
    }

    let composerDraftLength = 0;
    const composerSelectors =
      provider === 'chatgpt'
        ? ['#prompt-textarea', 'div[contenteditable="true"][id="prompt-textarea"]', 'textarea']
        : [
            'rich-textarea .ql-editor[contenteditable="true"]',
            '.ql-editor[contenteditable="true"]',
            'rich-textarea div[contenteditable="true"]',
            'div[contenteditable="true"][role="textbox"]',
          ];
    for (const sel of composerSelectors) {
      const el = document.querySelector<HTMLElement>(sel);
      if (el && (provider !== 'gemini' || !el.closest(nonChatChromeSelector))) {
        composerDraftLength =
          el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement
            ? el.value.replace(/\u200B/g, '').trim().length
            : (el.textContent || '').replace(/\u200B/g, '').trim().length;
        break;
      }
    }

    let bannerHint = '';
    if (!hasModelResponse && !isGenerating) {
      const alertEl = document.querySelector(
        'mat-dialog-container, [role="alertdialog"], snack-bar-container, simple-snack-bar, mat-snack-bar-container'
      );
      if (alertEl && isVisible(alertEl)) {
        const rawAlert = (alertEl.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 72);
        if (rawAlert) bannerHint = ` alert="${rawAlert}"`;
      }
    }
    const hasChatPath = /\/(?:u\/\d+\/)?(?:app|c)\/[a-zA-Z0-9_-]+/.test(window.location.pathname);
    const debugInfo = `chatPath=${hasChatPath} mr=${hasModelResponse} count=${responseCount} gen=${isGenerating} think=${isThinking} ui=${hasCompletionUi} draft=${composerDraftLength}${bannerHint}`;

    return {
      ok: true,
      responseText: bestText,
      hasCompleteJson: bestComplete,
      hasScriptKeys: bestHasScriptKeys,
      isGenerating,
      isThinking,
      hasCompletionUi,
      responseCount,
      hasModelResponse,
      hasChatPath,
      composerDraftLength,
      debugInfo,
    };
  } catch (err) {
    return {
      ok: false,
      error: `Webセッション応答読取DOM処理で例外が発生しました: ${err instanceof Error ? err.message : String(err)}`,
      responseText: '',
      hasCompleteJson: false,
      hasScriptKeys: false,
      isGenerating: false,
      isThinking: false,
      hasCompletionUi: false,
      responseCount: 0,
    };
  }
}

/**
 * Self-contained DOM script injected into gemini.google.com right after a script is generated.
 * Ensures the target notebook (default: "agentcast") exists and adds the newly generated chat to it.
 * Exported for jsdom unit testing.
 */
export async function runDomOrganizeCurrentGeminiChatToNotebook(
  notebookName: string,
  chatIdHint = '',
  stepDelayMs = 350
): Promise<GeminiNotebookCurrentChatResult> {
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const isJsdom = typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent || '');
  const d = (ms: number) => (isJsdom ? Math.min(ms, 20) : ms);

  const normalizeName = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();
  const targetNorm = normalizeName(notebookName || 'agentcast');

  const isVisible = (el: Element | null): el is HTMLElement => {
    if (!(el instanceof HTMLElement)) return false;
    if (el.getAttribute('aria-hidden') === 'true') return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
      return false;
    }
    if (!isJsdom) {
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) return false;
    }
    return true;
  };

  const getCleanText = (el: Element | null): string => {
    if (!el) return '';
    const skipSelector =
      'mat-icon, .mat-icon, .google-symbols, .material-symbols-outlined, .material-icons, svg, [aria-hidden="true"]';
    const parts: string[] = [];
    const walk = (node: Node) => {
      if (node.nodeType === Node.TEXT_NODE) {
        const t = node.textContent || '';
        if (t.trim()) parts.push(t.trim());
        return;
      }
      if (node.nodeType === Node.ELEMENT_NODE) {
        const elem = node as Element;
        if (elem.matches(skipSelector)) return;
        for (const child of Array.from(elem.childNodes)) {
          walk(child);
        }
      }
    };
    walk(el);
    return parts.join(' ').replace(/\s+/g, ' ').trim();
  };

  const setInputValue = (input: HTMLElement, value: string) => {
    input.focus();
    if (input instanceof HTMLInputElement || input instanceof HTMLTextAreaElement) {
      const proto =
        input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) {
        setter.call(input, value);
      } else {
        input.value = value;
      }
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    } else {
      input.textContent = value;
      input.dispatchEvent(
        new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value })
      );
    }
  };

  const findSidebarRoot = (): Element => {
    const candidates = [
      'bard-sidenav',
      'side-navigation-content',
      '[data-test-id="side-nav-container"]',
      'nav',
      'aside',
    ];
    for (const sel of candidates) {
      const el = document.querySelector(sel);
      if (el) return el;
    }
    return document.body;
  };

  const findHeadingElement = (root: Element, pattern: RegExp): Element | null => {
    const nodes = Array.from(root.querySelectorAll('h1, h2, h3, h4, div, span, p, button'));
    for (const el of nodes) {
      if (!isVisible(el)) continue;
      if (el.children.length > 2) continue;
      const txt = getCleanText(el);
      if (txt && txt.length <= 40 && pattern.test(txt)) {
        return el;
      }
    }
    return null;
  };

  const isAfterInDom = (a: Node, b: Node): boolean =>
    Boolean(b.compareDocumentPosition(a) & Node.DOCUMENT_POSITION_FOLLOWING);

  const isBeforeInDom = (a: Node, b: Node): boolean =>
    Boolean(b.compareDocumentPosition(a) & Node.DOCUMENT_POSITION_PRECEDING);

  const ensureSidebarOpen = async (): Promise<Element> => {
    let sidebar = findSidebarRoot();
    const hasSidebarMarkers = () => {
      const text = sidebar.textContent || '';
      return (
        /ノートブック|notebooks/i.test(text) ||
        /チャットを新規作成|new chat/i.test(text) ||
        Boolean(sidebar.querySelector('a[href*="/app/"], [data-test-id="conversation"]'))
      );
    };

    if (!isVisible(sidebar) || !hasSidebarMarkers()) {
      const menuBtnSelectors = [
        'button[data-test-id="side-nav-menu-button"]',
        'button[aria-label*="メイン メニュー"]',
        'button[aria-label*="Main menu" i]',
        'button[aria-label*="メニュー"]',
        'button[aria-label*="menu" i]',
      ];
      for (const sel of menuBtnSelectors) {
        const btn = document.querySelector<HTMLElement>(sel);
        if (btn && isVisible(btn)) {
          btn.click();
          await wait(d(600));
          sidebar = findSidebarRoot();
          break;
        }
      }
    }
    return sidebar;
  };

  const findCreateNotebookButton = (sidebar: Element): HTMLElement | null => {
    const createRegex =
      /ノートブックを新規作成|新しいノートブック|新規ノートブック|create (a )?new notebook|new notebook|create notebook/i;
    const candidates = Array.from(
      sidebar.querySelectorAll('button, a, [role="button"], [role="listitem"]')
    );
    for (const el of candidates) {
      if (!isVisible(el)) continue;
      const label = `${getCleanText(el)} ${el.getAttribute('aria-label') || ''}`.trim();
      if (createRegex.test(label)) return el;
    }
    return null;
  };

  const findNotebookSectionItems = (sidebar: Element): HTMLElement[] => {
    const createBtn = findCreateNotebookButton(sidebar);
    const nbHeading = findHeadingElement(sidebar, /^(ノートブック|notebooks?)$/i);
    const allHeading = findHeadingElement(sidebar, /^(すべて|recent|all|チャット|chats?)$/i);
    const anchorStart = createBtn || nbHeading;

    const results: HTMLElement[] = [];
    const seen = new Set<HTMLElement>();

    const candidates = Array.from(
      sidebar.querySelectorAll('a, button, [role="listitem"], [role="button"], [role="link"], [role="treeitem"]')
    );
    for (const el of candidates) {
      if (!isVisible(el)) continue;
      if (el === createBtn) continue;
      if (el.closest('button') && el.closest('button') !== el) continue;
      const href = el.getAttribute('href') || '';
      const testId = el.getAttribute('data-test-id') || '';
      const isExplicitNotebook = /\/notebook\//i.test(href) || /notebook/i.test(testId);
      const isInSection =
        anchorStart != null &&
        isAfterInDom(el, anchorStart) &&
        (!allHeading || isBeforeInDom(el, allHeading));

      if (!isExplicitNotebook && !isInSection) continue;
      if (allHeading && isAfterInDom(el, allHeading)) continue;

      const txt = getCleanText(el);
      if (!txt) continue;
      if (/ノートブックを新規作成|new notebook|create notebook/i.test(txt)) continue;
      // Ignore pure options menu buttons inside notebook rows
      if (/^(オプション|その他|more|options|actions)$/i.test(txt)) continue;
      const aria = el.getAttribute('aria-label') || '';
      if (/オプション|more options|actions menu/i.test(aria) && txt.length < 3) continue;

      if (!seen.has(el)) {
        seen.add(el);
        results.push(el);
      }
    }
    return results;
  };

  const findNotebookByName = (sidebar: Element, nameNorm: string): HTMLElement | null => {
    const items = findNotebookSectionItems(sidebar);
    for (const item of items) {
      if (normalizeName(getCleanText(item)) === nameNorm) return item;
    }
    return null;
  };

  const findRowOptionsButton = (row: HTMLElement): HTMLElement | null => {
    const containers: Element[] = [row];
    if (row.parentElement) containers.push(row.parentElement);

    const selectors = [
      'button[data-test-id*="actions-menu"]',
      'button[aria-label*="オプション"]',
      'button[aria-label*="その他"]',
      'button[aria-label*="メニュー"]',
      'button[aria-label*="More" i]',
      'button[aria-label*="Options" i]',
      'button[aria-label*="Actions" i]',
    ];
    for (const container of containers) {
      for (const sel of selectors) {
        const btn = container.querySelector<HTMLElement>(sel);
        if (btn && btn !== row && isVisible(btn)) return btn;
      }
      const buttons = Array.from(container.querySelectorAll<HTMLElement>('button'));
      for (const btn of buttons) {
        if (btn === row || !isVisible(btn)) continue;
        const iconText = (btn.textContent || '').trim().toLowerCase();
        if (iconText.includes('more_vert') || iconText.includes('more_horiz')) {
          return btn;
        }
      }
    }
    return null;
  };

  const getActiveOverlays = (): HTMLElement[] => {
    const els = Array.from(
      document.querySelectorAll<HTMLElement>(
        '[role="menu"], [role="dialog"], mat-dialog-container, .mat-mdc-menu-panel, .cdk-overlay-pane'
      )
    );
    return els.filter((el) => isVisible(el) && (el.textContent || '').trim().length > 0);
  };

  const closeOverlays = async () => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
    await wait(d(150));
  };

  const openItemContextMenu = async (row: HTMLElement): Promise<HTMLElement | null> => {
    if (typeof row.scrollIntoView === 'function') {
      row.scrollIntoView({ block: 'nearest' });
    }
    for (const evType of ['pointerenter', 'mouseenter', 'mouseover', 'pointermove']) {
      row.dispatchEvent(new MouseEvent(evType, { bubbles: true }));
      row.parentElement?.dispatchEvent(new MouseEvent(evType, { bubbles: true }));
    }
    await wait(d(180));

    const optBtn = findRowOptionsButton(row);
    if (!optBtn) return null;
    optBtn.click();
    await wait(d(stepDelayMs));

    const overlays = getActiveOverlays();
    return overlays[overlays.length - 1] || null;
  };

  const clickOverlayConfirmButton = async (
    pattern = /^(作成|保存|完了|追加|名前を変更|適用|ok|create|save|done|add|rename|apply)$/i
  ): Promise<boolean> => {
    const overlays = getActiveOverlays();
    for (let i = overlays.length - 1; i >= 0; i--) {
      const buttons = Array.from(overlays[i].querySelectorAll<HTMLElement>('button, [role="button"]'));
      for (const btn of buttons) {
        if (!isVisible(btn)) continue;
        if (btn instanceof HTMLButtonElement && btn.disabled) continue;
        if (btn.getAttribute('aria-disabled') === 'true') continue;
        const txt = getCleanText(btn);
        if (pattern.test(txt)) {
          btn.click();
          await wait(d(stepDelayMs));
          return true;
        }
      }
    }
    return false;
  };

  const ensureNotebookExists = async (): Promise<{ ok: boolean; created: boolean; error?: string }> => {
    let sidebar = await ensureSidebarOpen();
    if (findNotebookByName(sidebar, targetNorm)) {
      return { ok: true, created: false };
    }

    const beforeItems = new Set<HTMLElement>(findNotebookSectionItems(sidebar));
    const beforeHrefs = new Set(
      Array.from(beforeItems)
        .map((el) => el.getAttribute('href') || '')
        .filter(Boolean)
    );

    const createBtn = findCreateNotebookButton(sidebar);
    if (!createBtn) {
      return { ok: false, created: false, error: '「ノートブックを新規作成」ボタンが見つかりませんでした。' };
    }

    createBtn.click();
    await wait(d(900));

    // Strategy 1: Modal/dialog opened with a text input
    const overlays = getActiveOverlays();
    for (let i = overlays.length - 1; i >= 0; i--) {
      const input = overlays[i].querySelector<HTMLElement>(
        'input[type="text"], input:not([type]), textarea, [contenteditable="true"]'
      );
      if (input && isVisible(input)) {
        setInputValue(input, notebookName);
        await wait(d(200));
        const clicked = await clickOverlayConfirmButton();
        if (!clicked) {
          input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
          await wait(d(500));
        }
        sidebar = await ensureSidebarOpen();
        if (findNotebookByName(sidebar, targetNorm)) {
          return { ok: true, created: true };
        }
      }
    }

    // Strategy 2: Navigated to new notebook page with inline editable title (e.g. "Untitled notebook")
    const mainRoot = document.querySelector('main') || document.body;
    const inlineInputs = Array.from(
      mainRoot.querySelectorAll<HTMLElement>('input[type="text"], input:not([type]), [contenteditable="true"]')
    ).filter((el) => !sidebar.contains(el) && isVisible(el));
    for (const inp of inlineInputs) {
      const val =
        inp instanceof HTMLInputElement || inp instanceof HTMLTextAreaElement
          ? inp.value
          : getCleanText(inp);
      if (!val || /untitled notebook|無題のノートブック/i.test(val)) {
        setInputValue(inp, notebookName);
        inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
        inp.blur();
        await wait(d(700));
        sidebar = await ensureSidebarOpen();
        if (findNotebookByName(sidebar, targetNorm)) {
          return { ok: true, created: true };
        }
      }
    }

    // Strategy 3: Newly added "Untitled notebook" / "無題のノートブック" item in sidebar -> Rename via context menu
    sidebar = await ensureSidebarOpen();
    const afterItems = findNotebookSectionItems(sidebar);
    const newlyAdded = afterItems.find((el) => {
      const href = el.getAttribute('href') || '';
      if (href && beforeHrefs.has(href)) return false;
      return !beforeItems.has(el);
    });
    if (newlyAdded) {
      const menu = await openItemContextMenu(newlyAdded);
      if (menu) {
        const renameItem = Array.from(
          menu.querySelectorAll<HTMLElement>('[role="menuitem"], button, a, li')
        ).find((el) => isVisible(el) && /名前を変更|rename/i.test(getCleanText(el)));
        if (renameItem) {
          renameItem.click();
          await wait(d(stepDelayMs));
          const renameOverlays = getActiveOverlays();
          for (let i = renameOverlays.length - 1; i >= 0; i--) {
            const inp = renameOverlays[i].querySelector<HTMLElement>(
              'input[type="text"], input:not([type]), textarea, [contenteditable="true"]'
            );
            if (inp && isVisible(inp)) {
              setInputValue(inp, notebookName);
              await wait(d(200));
              const confirmed = await clickOverlayConfirmButton();
              if (!confirmed) {
                inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
                await wait(d(500));
              }
              break;
            }
          }
        }
      }
      sidebar = await ensureSidebarOpen();
      if (findNotebookByName(sidebar, targetNorm)) {
        return { ok: true, created: true };
      }
    }

    return {
      ok: false,
      created: false,
      error: `「${notebookName}」ノートブックの作成を確認できませんでした。`,
    };
  };

  const addChatRowToNotebook = async (row: HTMLElement): Promise<'added' | 'already' | 'failed'> => {
    const menu = await openItemContextMenu(row);
    if (!menu) return 'failed';

    const menuItems = Array.from(
      document.querySelectorAll<HTMLElement>(
        '[role="menu"] [role="menuitem"], [role="menu"] button, .mat-mdc-menu-panel button, .cdk-overlay-pane [role="menuitem"], .cdk-overlay-pane button'
      )
    );
    const addMenuItem = menuItems.find(
      (el) =>
        isVisible(el) &&
        /ノートブックに追加|add to notebook/i.test(getCleanText(el)) &&
        !/削除|remove/i.test(getCleanText(el))
    );
    if (!addMenuItem) {
      await closeOverlays();
      return 'failed';
    }

    addMenuItem.click();
    await wait(d(stepDelayMs + 100));

    const pickerOverlays = getActiveOverlays();
    let targetOption: HTMLElement | null = null;
    for (let i = pickerOverlays.length - 1; i >= 0; i--) {
      const options = Array.from(
        pickerOverlays[i].querySelectorAll<HTMLElement>(
          '[role="menuitem"], [role="menuitemcheckbox"], [role="option"], [role="checkbox"], button, label, li, .mat-mdc-list-item'
        )
      );
      for (const opt of options) {
        if (!isVisible(opt)) continue;
        if (normalizeName(getCleanText(opt)) === targetNorm) {
          targetOption = opt;
          break;
        }
      }
      if (targetOption) break;
    }

    if (!targetOption) {
      await closeOverlays();
      return 'failed';
    }

    const checkbox = targetOption.querySelector<HTMLInputElement>('input[type="checkbox"]');
    const alreadyChecked =
      targetOption.getAttribute('aria-checked') === 'true' ||
      targetOption.getAttribute('aria-selected') === 'true' ||
      Boolean(checkbox?.checked);

    if (alreadyChecked) {
      await closeOverlays();
      return 'already';
    }

    targetOption.click();
    await wait(d(stepDelayMs));

    // If a confirmation dialog stays open, click its confirm button
    if (getActiveOverlays().length > 0) {
      await clickOverlayConfirmButton(/^(追加|保存|完了|適用|ok|add|save|done|apply)$/i);
    }
    await closeOverlays();
    return 'added';
  };

  const findChatRowsInAllSection = (sidebar: Element): HTMLElement[] => {
    const allHeading = findHeadingElement(sidebar, /^(すべて|recent|all|チャット|chats?)$/i);
    const results: HTMLElement[] = [];
    const seen = new Set<string>();

    const candidates = Array.from(
      sidebar.querySelectorAll<HTMLElement>(
        'a[href*="/app/"], [data-test-id="conversation"], .conversation'
      )
    );
    for (const el of candidates) {
      if (!isVisible(el)) continue;
      if (allHeading && isBeforeInDom(el, allHeading)) continue;
      const href = el.getAttribute('href') || '';
      if (href && /\/app\/?$/.test(href)) continue;
      const key = href || getCleanText(el);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      results.push(el);
    }

    if (results.length > 0) return results;

    if (allHeading) {
      const fallbackItems = Array.from(
        sidebar.querySelectorAll<HTMLElement>('[role="listitem"], a, button')
      );
      for (const el of fallbackItems) {
        if (!isVisible(el) || !isAfterInDom(el, allHeading)) continue;
        const txt = getCleanText(el);
        if (!txt || /^(もっと見る|さらに表示|show more|load more|設定とヘルプ|settings)/i.test(txt)) {
          continue;
        }
        const aria = el.getAttribute('aria-label') || '';
        if (/オプション|more options|actions menu/i.test(aria)) continue;
        if (seen.has(txt)) continue;
        seen.add(txt);
        results.push(el);
      }
    }
    return results;
  };

  // --- Main flow for current chat ---
  const urlMatch = window.location.pathname.match(/\/app\/([a-zA-Z0-9_-]+)/);
  const chatId = chatIdHint || urlMatch?.[1] || '';

  const nbRes = await ensureNotebookExists();
  if (!nbRes.ok) {
    return {
      ok: false,
      notebookName,
      createdNotebook: nbRes.created,
      status: 'failed',
      chatId,
      error: nbRes.error,
    };
  }

  const sidebar = await ensureSidebarOpen();
  const rows = findChatRowsInAllSection(sidebar);
  let targetRow: HTMLElement | null = null;
  if (chatId) {
    targetRow =
      rows.find((r) => (r.getAttribute('href') || '').includes(chatId)) ||
      sidebar.querySelector<HTMLElement>(`a[href*="${chatId}"]`);
  }
  if (!targetRow) {
    targetRow =
      rows.find(
        (r) =>
          r.getAttribute('aria-current') === 'page' ||
          r.classList.contains('selected') ||
          r.classList.contains('active')
      ) ||
      rows[0] ||
      null;
  }

  if (!targetRow) {
    return {
      ok: false,
      notebookName,
      createdNotebook: nbRes.created,
      status: 'failed',
      chatId,
      error: 'サイドバーに対象の会話が見つかりませんでした。',
    };
  }

  const addStatus = await addChatRowToNotebook(targetRow);
  return {
    ok: addStatus !== 'failed',
    notebookName,
    createdNotebook: nbRes.created,
    status: addStatus,
    chatId,
    error: addStatus === 'failed' ? `「${notebookName}」ノートブックへの追加に失敗しました。` : undefined,
  };
}

/**
 * Self-contained DOM script injected into gemini.google.com to scan all past chats in "すべて",
 * identify agentCast podcast scripts by inspecting conversation content, and add them to the target notebook.
 * Exported for jsdom unit testing.
 */
export async function runDomOrganizePastGeminiScriptsToNotebook(
  notebookName: string,
  maxChats = 200
): Promise<GeminiNotebookOrganizeResult> {
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const isJsdom = typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent || '');
  const d = (ms: number) => (isJsdom ? Math.min(ms, 15) : ms);

  const normalizeName = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();
  const targetNorm = normalizeName(notebookName || 'agentcast');

  const isScriptText = (text: string): boolean => {
    if (!text) return false;
    if (
      text.includes('ポッドキャスト番組の構成作家') ||
      text.includes('ユーザーのフォロー中SNS・購読サイトから集めた未読アイテム一覧') ||
      text.includes('ラジオ番組台本をJSON形式で作成してください')
    ) {
      return true;
    }
    return (
      text.includes('"chapters"') &&
      text.includes('"turns"') &&
      (text.includes('"HostA"') || text.includes('"spokenText"') || text.includes('"sourceIds"'))
    );
  };

  const reportProgress = (
    scanned: number,
    total: number,
    added: number,
    already: number,
    skipped: number,
    stage: string
  ) => {
    try {
      if (typeof chrome !== 'undefined' && chrome.runtime?.sendMessage) {
        void chrome.runtime.sendMessage({
          type: 'GEMINI_NOTEBOOK_ORGANIZE_PROGRESS',
          scanned,
          total,
          added,
          already,
          skipped,
          stage,
        });
      }
    } catch {
      // Best-effort progress updates
    }
  };

  // Detect sign-in state
  const hrefLower = window.location.href.toLowerCase();
  if (hrefLower.includes('accounts.google.com') || hrefLower.includes('/auth/login')) {
    return {
      ok: false,
      notebookName,
      createdNotebook: false,
      totalScanned: 0,
      addedCount: 0,
      alreadyCount: 0,
      skippedCount: 0,
      failedCount: 0,
      error: 'Gemini にブラウザでログインしてから再実行してください。',
    };
  }

  const isVisible = (el: Element | null): el is HTMLElement => {
    if (!(el instanceof HTMLElement)) return false;
    if (el.getAttribute('aria-hidden') === 'true') return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
      return false;
    }
    if (!isJsdom) {
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) return false;
    }
    return true;
  };

  const getCleanText = (el: Element | null): string => {
    if (!el) return '';
    const skipSelector =
      'mat-icon, .mat-icon, .google-symbols, .material-symbols-outlined, .material-icons, svg, [aria-hidden="true"]';
    const parts: string[] = [];
    const walk = (node: Node) => {
      if (node.nodeType === Node.TEXT_NODE) {
        const t = node.textContent || '';
        if (t.trim()) parts.push(t.trim());
        return;
      }
      if (node.nodeType === Node.ELEMENT_NODE) {
        const elem = node as Element;
        if (elem.matches(skipSelector)) return;
        for (const child of Array.from(elem.childNodes)) {
          walk(child);
        }
      }
    };
    walk(el);
    return parts.join(' ').replace(/\s+/g, ' ').trim();
  };

  const setInputValue = (input: HTMLElement, value: string) => {
    input.focus();
    if (input instanceof HTMLInputElement || input instanceof HTMLTextAreaElement) {
      const proto =
        input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) {
        setter.call(input, value);
      } else {
        input.value = value;
      }
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    } else {
      input.textContent = value;
      input.dispatchEvent(
        new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value })
      );
    }
  };

  const findSidebarRoot = (): Element => {
    const candidates = [
      'bard-sidenav',
      'side-navigation-content',
      '[data-test-id="side-nav-container"]',
      'nav',
      'aside',
    ];
    for (const sel of candidates) {
      const el = document.querySelector(sel);
      if (el) return el;
    }
    return document.body;
  };

  const findHeadingElement = (root: Element, pattern: RegExp): Element | null => {
    const nodes = Array.from(root.querySelectorAll('h1, h2, h3, h4, div, span, p, button'));
    for (const el of nodes) {
      if (!isVisible(el)) continue;
      if (el.children.length > 2) continue;
      const txt = getCleanText(el);
      if (txt && txt.length <= 40 && pattern.test(txt)) {
        return el;
      }
    }
    return null;
  };

  const isAfterInDom = (a: Node, b: Node): boolean =>
    Boolean(b.compareDocumentPosition(a) & Node.DOCUMENT_POSITION_FOLLOWING);

  const isBeforeInDom = (a: Node, b: Node): boolean =>
    Boolean(b.compareDocumentPosition(a) & Node.DOCUMENT_POSITION_PRECEDING);

  const ensureSidebarOpen = async (): Promise<Element> => {
    let sidebar = findSidebarRoot();
    const hasSidebarMarkers = () => {
      const text = sidebar.textContent || '';
      return (
        /ノートブック|notebooks/i.test(text) ||
        /チャットを新規作成|new chat/i.test(text) ||
        Boolean(sidebar.querySelector('a[href*="/app/"], [data-test-id="conversation"]'))
      );
    };

    if (!isVisible(sidebar) || !hasSidebarMarkers()) {
      const menuBtnSelectors = [
        'button[data-test-id="side-nav-menu-button"]',
        'button[aria-label*="メイン メニュー"]',
        'button[aria-label*="Main menu" i]',
        'button[aria-label*="メニュー"]',
        'button[aria-label*="menu" i]',
      ];
      for (const sel of menuBtnSelectors) {
        const btn = document.querySelector<HTMLElement>(sel);
        if (btn && isVisible(btn)) {
          btn.click();
          await wait(d(600));
          sidebar = findSidebarRoot();
          break;
        }
      }
    }
    return sidebar;
  };

  const findCreateNotebookButton = (sidebar: Element): HTMLElement | null => {
    const createRegex =
      /ノートブックを新規作成|新しいノートブック|新規ノートブック|create (a )?new notebook|new notebook|create notebook/i;
    const candidates = Array.from(
      sidebar.querySelectorAll('button, a, [role="button"], [role="listitem"]')
    );
    for (const el of candidates) {
      if (!isVisible(el)) continue;
      const label = `${getCleanText(el)} ${el.getAttribute('aria-label') || ''}`.trim();
      if (createRegex.test(label)) return el;
    }
    return null;
  };

  const findNotebookSectionItems = (sidebar: Element): HTMLElement[] => {
    const createBtn = findCreateNotebookButton(sidebar);
    const nbHeading = findHeadingElement(sidebar, /^(ノートブック|notebooks?)$/i);
    const allHeading = findHeadingElement(sidebar, /^(すべて|recent|all|チャット|chats?)$/i);
    const anchorStart = createBtn || nbHeading;

    const results: HTMLElement[] = [];
    const seen = new Set<HTMLElement>();

    const candidates = Array.from(
      sidebar.querySelectorAll('a, button, [role="listitem"], [role="button"], [role="link"], [role="treeitem"]')
    );
    for (const el of candidates) {
      if (!isVisible(el)) continue;
      if (el === createBtn) continue;
      if (el.closest('button') && el.closest('button') !== el) continue;
      const href = el.getAttribute('href') || '';
      const testId = el.getAttribute('data-test-id') || '';
      const isExplicitNotebook = /\/notebook\//i.test(href) || /notebook/i.test(testId);
      const isInSection =
        anchorStart != null &&
        isAfterInDom(el, anchorStart) &&
        (!allHeading || isBeforeInDom(el, allHeading));

      if (!isExplicitNotebook && !isInSection) continue;
      if (allHeading && isAfterInDom(el, allHeading)) continue;

      const txt = getCleanText(el);
      if (!txt) continue;
      if (/ノートブックを新規作成|new notebook|create notebook/i.test(txt)) continue;
      if (/^(オプション|その他|more|options|actions)$/i.test(txt)) continue;
      const aria = el.getAttribute('aria-label') || '';
      if (/オプション|more options|actions menu/i.test(aria) && txt.length < 3) continue;

      if (!seen.has(el)) {
        seen.add(el);
        results.push(el);
      }
    }
    return results;
  };

  const findNotebookByName = (sidebar: Element, nameNorm: string): HTMLElement | null => {
    const items = findNotebookSectionItems(sidebar);
    for (const item of items) {
      if (normalizeName(getCleanText(item)) === nameNorm) return item;
    }
    return null;
  };

  const findRowOptionsButton = (row: HTMLElement): HTMLElement | null => {
    const containers: Element[] = [row];
    if (row.parentElement) containers.push(row.parentElement);
    const selectors = [
      'button[data-test-id*="actions-menu"]',
      'button[aria-label*="オプション"]',
      'button[aria-label*="その他"]',
      'button[aria-label*="メニュー"]',
      'button[aria-label*="More" i]',
      'button[aria-label*="Options" i]',
      'button[aria-label*="Actions" i]',
    ];
    for (const container of containers) {
      for (const sel of selectors) {
        const btn = container.querySelector<HTMLElement>(sel);
        if (btn && btn !== row && isVisible(btn)) return btn;
      }
      const buttons = Array.from(container.querySelectorAll<HTMLElement>('button'));
      for (const btn of buttons) {
        if (btn === row || !isVisible(btn)) continue;
        const iconText = (btn.textContent || '').trim().toLowerCase();
        if (iconText.includes('more_vert') || iconText.includes('more_horiz')) {
          return btn;
        }
      }
    }
    return null;
  };

  const getActiveOverlays = (): HTMLElement[] => {
    const els = Array.from(
      document.querySelectorAll<HTMLElement>(
        '[role="menu"], [role="dialog"], mat-dialog-container, .mat-mdc-menu-panel, .cdk-overlay-pane'
      )
    );
    return els.filter((el) => isVisible(el) && (el.textContent || '').trim().length > 0);
  };

  const closeOverlays = async () => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
    await wait(d(150));
  };

  const openItemContextMenu = async (row: HTMLElement): Promise<HTMLElement | null> => {
    if (typeof row.scrollIntoView === 'function') {
      row.scrollIntoView({ block: 'nearest' });
    }
    for (const evType of ['pointerenter', 'mouseenter', 'mouseover', 'pointermove']) {
      row.dispatchEvent(new MouseEvent(evType, { bubbles: true }));
      row.parentElement?.dispatchEvent(new MouseEvent(evType, { bubbles: true }));
    }
    await wait(d(160));

    const optBtn = findRowOptionsButton(row);
    if (!optBtn) return null;
    optBtn.click();
    await wait(d(320));

    const overlays = getActiveOverlays();
    return overlays[overlays.length - 1] || null;
  };

  const clickOverlayConfirmButton = async (
    pattern = /^(作成|保存|完了|追加|名前を変更|適用|ok|create|save|done|add|rename|apply)$/i
  ): Promise<boolean> => {
    const overlays = getActiveOverlays();
    for (let i = overlays.length - 1; i >= 0; i--) {
      const buttons = Array.from(overlays[i].querySelectorAll<HTMLElement>('button, [role="button"]'));
      for (const btn of buttons) {
        if (!isVisible(btn)) continue;
        if (btn instanceof HTMLButtonElement && btn.disabled) continue;
        if (btn.getAttribute('aria-disabled') === 'true') continue;
        const txt = getCleanText(btn);
        if (pattern.test(txt)) {
          btn.click();
          await wait(d(350));
          return true;
        }
      }
    }
    return false;
  };

  const ensureNotebookExists = async (): Promise<{ ok: boolean; created: boolean; error?: string }> => {
    let sidebar = await ensureSidebarOpen();
    if (findNotebookByName(sidebar, targetNorm)) {
      return { ok: true, created: false };
    }

    const beforeItems = new Set<HTMLElement>(findNotebookSectionItems(sidebar));
    const beforeHrefs = new Set(
      Array.from(beforeItems)
        .map((el) => el.getAttribute('href') || '')
        .filter(Boolean)
    );

    const createBtn = findCreateNotebookButton(sidebar);
    if (!createBtn) {
      return { ok: false, created: false, error: '「ノートブックを新規作成」ボタンが見つかりませんでした。' };
    }

    createBtn.click();
    await wait(d(900));

    // Strategy 1: Modal/dialog
    const overlays = getActiveOverlays();
    for (let i = overlays.length - 1; i >= 0; i--) {
      const input = overlays[i].querySelector<HTMLElement>(
        'input[type="text"], input:not([type]), textarea, [contenteditable="true"]'
      );
      if (input && isVisible(input)) {
        setInputValue(input, notebookName);
        await wait(d(200));
        const clicked = await clickOverlayConfirmButton();
        if (!clicked) {
          input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
          await wait(d(500));
        }
        sidebar = await ensureSidebarOpen();
        if (findNotebookByName(sidebar, targetNorm)) {
          return { ok: true, created: true };
        }
      }
    }

    // Strategy 2: Inline editable title
    const mainRoot = document.querySelector('main') || document.body;
    const inlineInputs = Array.from(
      mainRoot.querySelectorAll<HTMLElement>('input[type="text"], input:not([type]), [contenteditable="true"]')
    ).filter((el) => !sidebar.contains(el) && isVisible(el));
    for (const inp of inlineInputs) {
      const val =
        inp instanceof HTMLInputElement || inp instanceof HTMLTextAreaElement
          ? inp.value
          : getCleanText(inp);
      if (!val || /untitled notebook|無題のノートブック/i.test(val)) {
        setInputValue(inp, notebookName);
        inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
        inp.blur();
        await wait(d(700));
        sidebar = await ensureSidebarOpen();
        if (findNotebookByName(sidebar, targetNorm)) {
          return { ok: true, created: true };
        }
      }
    }

    // Strategy 3: Newly added sidebar item rename
    sidebar = await ensureSidebarOpen();
    const afterItems = findNotebookSectionItems(sidebar);
    const newlyAdded = afterItems.find((el) => {
      const href = el.getAttribute('href') || '';
      if (href && beforeHrefs.has(href)) return false;
      return !beforeItems.has(el);
    });
    if (newlyAdded) {
      const menu = await openItemContextMenu(newlyAdded);
      if (menu) {
        const renameItem = Array.from(
          menu.querySelectorAll<HTMLElement>('[role="menuitem"], button, a, li')
        ).find((el) => isVisible(el) && /名前を変更|rename/i.test(getCleanText(el)));
        if (renameItem) {
          renameItem.click();
          await wait(d(350));
          const renameOverlays = getActiveOverlays();
          for (let i = renameOverlays.length - 1; i >= 0; i--) {
            const inp = renameOverlays[i].querySelector<HTMLElement>(
              'input[type="text"], input:not([type]), textarea, [contenteditable="true"]'
            );
            if (inp && isVisible(inp)) {
              setInputValue(inp, notebookName);
              await wait(d(200));
              const confirmed = await clickOverlayConfirmButton();
              if (!confirmed) {
                inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
                await wait(d(500));
              }
              break;
            }
          }
        }
      }
      sidebar = await ensureSidebarOpen();
      if (findNotebookByName(sidebar, targetNorm)) {
        return { ok: true, created: true };
      }
    }

    return {
      ok: false,
      created: false,
      error: `「${notebookName}」ノートブックの作成を確認できませんでした。`,
    };
  };

  const addChatRowToNotebook = async (row: HTMLElement): Promise<'added' | 'already' | 'failed'> => {
    const menu = await openItemContextMenu(row);
    if (!menu) return 'failed';

    const menuItems = Array.from(
      document.querySelectorAll<HTMLElement>(
        '[role="menu"] [role="menuitem"], [role="menu"] button, .mat-mdc-menu-panel button, .cdk-overlay-pane [role="menuitem"], .cdk-overlay-pane button'
      )
    );
    const addMenuItem = menuItems.find(
      (el) =>
        isVisible(el) &&
        /ノートブックに追加|add to notebook/i.test(getCleanText(el)) &&
        !/削除|remove/i.test(getCleanText(el))
    );
    if (!addMenuItem) {
      await closeOverlays();
      return 'failed';
    }

    addMenuItem.click();
    await wait(d(420));

    const pickerOverlays = getActiveOverlays();
    let targetOption: HTMLElement | null = null;
    for (let i = pickerOverlays.length - 1; i >= 0; i--) {
      const options = Array.from(
        pickerOverlays[i].querySelectorAll<HTMLElement>(
          '[role="menuitem"], [role="menuitemcheckbox"], [role="option"], [role="checkbox"], button, label, li, .mat-mdc-list-item'
        )
      );
      for (const opt of options) {
        if (!isVisible(opt)) continue;
        if (normalizeName(getCleanText(opt)) === targetNorm) {
          targetOption = opt;
          break;
        }
      }
      if (targetOption) break;
    }

    if (!targetOption) {
      await closeOverlays();
      return 'failed';
    }

    const checkbox = targetOption.querySelector<HTMLInputElement>('input[type="checkbox"]');
    const alreadyChecked =
      targetOption.getAttribute('aria-checked') === 'true' ||
      targetOption.getAttribute('aria-selected') === 'true' ||
      Boolean(checkbox?.checked);

    if (alreadyChecked) {
      await closeOverlays();
      return 'already';
    }

    targetOption.click();
    await wait(d(350));

    if (getActiveOverlays().length > 0) {
      await clickOverlayConfirmButton(/^(追加|保存|完了|適用|ok|add|save|done|apply)$/i);
    }
    await closeOverlays();
    return 'added';
  };

  const findChatRowsInAllSection = (sidebar: Element): HTMLElement[] => {
    const allHeading = findHeadingElement(sidebar, /^(すべて|recent|all|チャット|chats?)$/i);
    const results: HTMLElement[] = [];
    const seen = new Set<string>();

    const candidates = Array.from(
      sidebar.querySelectorAll<HTMLElement>(
        'a[href*="/app/"], [data-test-id="conversation"], .conversation'
      )
    );
    for (const el of candidates) {
      if (!isVisible(el)) continue;
      if (allHeading && isBeforeInDom(el, allHeading)) continue;
      const href = el.getAttribute('href') || '';
      if (href && /\/app\/?$/.test(href)) continue;
      const key = href || getCleanText(el);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      results.push(el);
    }

    if (results.length > 0) return results;

    if (allHeading) {
      const fallbackItems = Array.from(
        sidebar.querySelectorAll<HTMLElement>('[role="listitem"], a, button')
      );
      for (const el of fallbackItems) {
        if (!isVisible(el) || !isAfterInDom(el, allHeading)) continue;
        const txt = getCleanText(el);
        if (!txt || /^(もっと見る|さらに表示|show more|load more|設定とヘルプ|settings)/i.test(txt)) {
          continue;
        }
        const aria = el.getAttribute('aria-label') || '';
        if (/オプション|more options|actions menu/i.test(aria)) continue;
        if (seen.has(txt)) continue;
        seen.add(txt);
        results.push(el);
      }
    }
    return results;
  };

  const readConversationText = (): string => {
    const selectors = [
      'user-query',
      '.query-text',
      '[data-test-id*="user-query"]',
      'message-content',
      'model-response',
      '.model-response-text',
    ];
    const parts: string[] = [];
    for (const sel of selectors) {
      for (const node of Array.from(document.querySelectorAll(sel))) {
        const txt = (node.textContent || '').trim();
        if (txt) parts.push(txt);
      }
    }
    if (parts.length > 0) return parts.join('\n');
    const mainEl = document.querySelector('main');
    return (mainEl?.textContent || '').trim();
  };

  // --- Step 1: Ensure notebook exists ---
  reportProgress(0, 0, 0, 0, 0, `「${notebookName}」ノートブックを確認中...`);
  const nbRes = await ensureNotebookExists();
  if (!nbRes.ok) {
    return {
      ok: false,
      notebookName,
      createdNotebook: nbRes.created,
      totalScanned: 0,
      addedCount: 0,
      alreadyCount: 0,
      skippedCount: 0,
      failedCount: 0,
      error: nbRes.error,
    };
  }

  // --- Step 2: Best-effort collect chats already inside target notebook ---
  const alreadyInNotebookIds = new Set<string>();
  let sidebar = await ensureSidebarOpen();
  const nbEl = findNotebookByName(sidebar, targetNorm);
  if (nbEl && !isJsdom) {
    nbEl.click();
    await wait(d(900));
    const mainArea = document.querySelector('main') || document.body;
    for (const link of Array.from(mainArea.querySelectorAll<HTMLAnchorElement>('a[href*="/app/"]'))) {
      if (sidebar.contains(link)) continue;
      const m = (link.getAttribute('href') || '').match(/\/app\/([a-zA-Z0-9_-]+)/);
      if (m?.[1]) alreadyInNotebookIds.add(m[1]);
    }
  }

  // --- Step 3: Scroll sidebar to load past chats ---
  sidebar = await ensureSidebarOpen();
  reportProgress(0, 0, 0, 0, 0, '過去の会話一覧を読み込み中...');

  const findScrollableContainer = (root: Element): HTMLElement | null => {
    const preferred = root.querySelector<HTMLElement>(
      'infinite-scroller, .overflow-container, .conversations-container, bard-sidenav-content'
    );
    if (preferred && preferred.scrollHeight > preferred.clientHeight) return preferred;
    const rows = findChatRowsInAllSection(root);
    let cur: HTMLElement | null = rows[0]?.parentElement || null;
    while (cur && cur !== document.body) {
      if (cur.scrollHeight > cur.clientHeight + 20) return cur;
      cur = cur.parentElement;
    }
    return null;
  };

  let prevRowCount = 0;
  let stagnantRounds = 0;
  for (let round = 0; round < 20; round++) {
    const showMoreBtn = Array.from(sidebar.querySelectorAll<HTMLElement>('button, a')).find(
      (el) => isVisible(el) && /^(もっと見る|さらに表示|show more|load more)$/i.test(getCleanText(el))
    );
    if (showMoreBtn) {
      showMoreBtn.click();
      await wait(d(600));
    }
    const scroller = findScrollableContainer(sidebar);
    if (scroller) {
      scroller.scrollTop = scroller.scrollHeight;
      await wait(d(650));
    }
    const count = findChatRowsInAllSection(sidebar).length;
    if (count >= maxChats) break;
    if (count === prevRowCount) {
      stagnantRounds++;
      if (stagnantRounds >= 2) break;
    } else {
      prevRowCount = count;
      stagnantRounds = 0;
    }
  }

  const scroller = findScrollableContainer(sidebar);
  if (scroller) scroller.scrollTop = 0;

  // Snapshot targets by stable key (href or title + index)
  const initialRows = findChatRowsInAllSection(sidebar).slice(0, maxChats);
  const targets = initialRows.map((row, idx) => {
    const href = row.getAttribute('href') || '';
    const m = href.match(/\/app\/([a-zA-Z0-9_-]+)/);
    return {
      idx,
      href,
      chatId: m?.[1] || '',
      title: getCleanText(row),
    };
  });

  let addedCount = 0;
  let alreadyCount = 0;
  let skippedCount = 0;
  let failedCount = 0;
  let totalScanned = 0;

  for (let i = 0; i < targets.length; i++) {
    const target = targets[i];
    totalScanned++;
    reportProgress(
      totalScanned,
      targets.length,
      addedCount,
      alreadyCount,
      skippedCount,
      `過去の会話をスキャン中 (${totalScanned}/${targets.length}件・追加${addedCount}件)...`
    );

    if (target.chatId && alreadyInNotebookIds.has(target.chatId)) {
      alreadyCount++;
      continue;
    }

    sidebar = await ensureSidebarOpen();
    const currentRows = findChatRowsInAllSection(sidebar);
    const locateRow = (): HTMLElement | null => {
      if (target.chatId) {
        const byId = currentRows.find((r) => (r.getAttribute('href') || '').includes(target.chatId));
        if (byId) return byId;
      }
      if (target.href) {
        const byHref = currentRows.find((r) => r.getAttribute('href') === target.href);
        if (byHref) return byHref;
      }
      const byTitle = currentRows.find((r) => getCleanText(r) === target.title);
      return byTitle || currentRows[target.idx] || null;
    };

    const rowToOpen = locateRow();
    if (!rowToOpen) {
      skippedCount++;
      continue;
    }

    const prevText = readConversationText().slice(0, 200);
    const prevHref = window.location.href;
    rowToOpen.click();

    // Wait for conversation content or URL to update
    for (let tick = 0; tick < 12; tick++) {
      await wait(d(280));
      const nowText = readConversationText();
      const urlChanged =
        (target.chatId && window.location.href.includes(target.chatId)) ||
        window.location.href !== prevHref;
      if (nowText && (nowText.slice(0, 200) !== prevText || urlChanged)) {
        break;
      }
    }
    await wait(d(220));

    const conversationText = readConversationText();
    if (!isScriptText(conversationText)) {
      skippedCount++;
      continue;
    }

    // Re-locate row in case Angular re-rendered the list after navigation
    sidebar = await ensureSidebarOpen();
    const refreshedRows = findChatRowsInAllSection(sidebar);
    const rowToAdd =
      (target.chatId
        ? refreshedRows.find((r) => (r.getAttribute('href') || '').includes(target.chatId))
        : null) ||
      (target.href ? refreshedRows.find((r) => r.getAttribute('href') === target.href) : null) ||
      refreshedRows.find((r) => getCleanText(r) === target.title) ||
      rowToOpen;

    const status = await addChatRowToNotebook(rowToAdd);
    if (status === 'added') {
      addedCount++;
      if (target.chatId) alreadyInNotebookIds.add(target.chatId);
    } else if (status === 'already') {
      alreadyCount++;
      if (target.chatId) alreadyInNotebookIds.add(target.chatId);
    } else {
      failedCount++;
    }
  }

  return {
    ok: true,
    notebookName,
    createdNotebook: nbRes.created,
    totalScanned,
    addedCount,
    alreadyCount,
    skippedCount,
    failedCount,
  };
}

export interface WebSessionPollDecisionInput {
  provider: 'chatgpt' | 'gemini';
  pollState: WebSessionPollState;
  initialCount: number;
  requireScriptKeys: boolean;
  requiredSentinel?: string;
  stablePolls: number;
  elapsedMs: number;
}

/**
 * Pure decision helper for the Service Worker polling loop.
 * Guards against premature exit on unrelated Gemini Neon notifications/status cards
 * or pre-navigation home-screen DOM before the real podcast script <model-response> arrives.
 * Exported for unit testing.
 */
export function evaluateWebSessionPollDecision(input: WebSessionPollDecisionInput): {
  effectiveText: string;
  shouldAccept: boolean;
} {
  const {
    provider,
    pollState,
    initialCount,
    requireScriptKeys,
    requiredSentinel,
    stablePolls,
    elapsedMs,
  } = input;
  const rawTxt = pollState.responseText || '';

  // On a brand-new Gemini chat (/app), ignore stray fallback text before a <model-response> mounts
  // or the URL navigates to /app/<chatId> (unless valid script keys are already present).
  if (
    provider === 'gemini' &&
    initialCount === 0 &&
    pollState.hasModelResponse === false &&
    pollState.hasChatPath === false &&
    !pollState.hasScriptKeys
  ) {
    return { effectiveText: '', shouldAccept: false };
  }

  if (!rawTxt) {
    return { effectiveText: '', shouldAccept: false };
  }

  // 1. Explicit sentinel fast-accept (works for both Markdown and JSON)
  if (requiredSentinel && rawTxt.includes(requiredSentinel)) {
    if (!pollState.isGenerating && ((pollState.hasCompletionUi && stablePolls >= 1) || stablePolls >= 2)) {
      return { effectiveText: rawTxt, shouldAccept: true };
    }
    if (stablePolls >= 5) {
      return { effectiveText: rawTxt, shouldAccept: true };
    }
  }

  const meetsJsonRequirement =
    pollState.hasCompleteJson && (!requireScriptKeys || Boolean(pollState.hasScriptKeys));

  // 2. Self-delimiting valid JSON fast-completion (never blocked if LLM omitted an optional trailing sentinel)
  if (meetsJsonRequirement && (!requiredSentinel || requireScriptKeys)) {
    if (!pollState.isGenerating && ((pollState.hasCompletionUi && stablePolls >= 1) || stablePolls >= 2)) {
      return { effectiveText: rawTxt, shouldAccept: true };
    }
    if (stablePolls >= 5) {
      return { effectiveText: rawTxt, shouldAccept: true };
    }
  }

  // If caller explicitly demanded a Markdown sentinel (requireScriptKeys === false), give streaming time before falling back
  if (requiredSentinel && !requireScriptKeys && !rawTxt.includes(requiredSentinel)) {
    if (pollState.isGenerating && stablePolls < 14) {
      return { effectiveText: rawTxt, shouldAccept: false };
    }
    if (!pollState.isGenerating && elapsedMs < 20_000 && stablePolls < 6) {
      return { effectiveText: rawTxt, shouldAccept: false };
    }
  }

  const hasScriptKeywordHint =
    rawTxt.includes('"chapters"') ||
    rawTxt.includes('"turns"') ||
    (rawTxt.includes('"scenes"') && rawTxt.includes('"beats"'));
  const hasActualResponseContainer = pollState.hasModelResponse !== false;

  // 3. Non-script mode (Markdown dossier / plain text / generic digest):
  //    Accept cleanly regardless of whether braces ({ / }) or hover-only completion UI exist!
  if (!requireScriptKeys) {
    if (!pollState.isGenerating) {
      const neededStable = requiredSentinel ? (pollState.hasCompletionUi ? 5 : 7) : pollState.hasCompletionUi ? 2 : 5;
      if (hasActualResponseContainer && rawTxt.trim().length >= 40 && stablePolls >= neededStable) {
        return { effectiveText: rawTxt, shouldAccept: true };
      }
      if (pollState.hasCompletionUi && stablePolls >= 4) {
        return { effectiveText: rawTxt, shouldAccept: true };
      }
    } else if (hasActualResponseContainer && rawTxt.trim().length >= 120 && elapsedMs >= 30_000 && stablePolls >= 14) {
      // Escape hatch against stuck/false-positive isGenerating after 21s of zero text change
      return { effectiveText: rawTxt, shouldAccept: true };
    }
  }

  // 4. Script JSON fallback when strict JSON.parse failed (minor syntax quirk repairable by json-repair)
  if (rawTxt.includes('{') && rawTxt.includes('}')) {
    if (pollState.hasScriptKeys || hasScriptKeywordHint) {
      if (!pollState.isGenerating && ((pollState.hasCompletionUi && stablePolls >= 3) || stablePolls >= 6)) {
        return { effectiveText: rawTxt, shouldAccept: true };
      }
      if (pollState.isGenerating && stablePolls >= 14) {
        return { effectiveText: rawTxt, shouldAccept: true };
      }
    } else if (!pollState.isGenerating && hasActualResponseContainer && elapsedMs >= 30_000) {
      // Unrelated JSON/braces without script keys: wait longer so transient status/tool cards
      // never abort a podcast script that is still starting or thinking.
      if (
        (pollState.hasCompletionUi && stablePolls >= 12) ||
        (elapsedMs >= 60_000 && stablePolls >= 20)
      ) {
        return { effectiveText: rawTxt, shouldAccept: true };
      }
    }
  }

  // 5. Plain prose fallback when requireScriptKeys was true (lets caller produce a clear JSON parse error rather than a 6-min hang)
  if (!pollState.isGenerating && hasActualResponseContainer && elapsedMs >= 30_000) {
    if ((pollState.hasCompletionUi && stablePolls >= 10) || (elapsedMs >= 60_000 && stablePolls >= 16)) {
      return { effectiveText: rawTxt, shouldAccept: true };
    }
  }

  return { effectiveText: rawTxt, shouldAccept: false };
}

export async function runPromptViaWebSession(
  provider: 'chatgpt' | 'gemini',
  prompt: string,
  options?: WebSessionPromptOptions
): Promise<string> {
  if (__AGENTCAST_TARGET__ !== 'main') {
    throw new Error('Webセッション連携モードは個人用（mainブランチ）ビルド専用です。');
  }

  const targetUrl =
    provider === 'chatgpt' ? 'https://chatgpt.com/' : 'https://gemini.google.com/app';

  const runMainWorldGeminiSubmitNudge = async (targetTabId: number): Promise<boolean> => {
    if (provider !== 'gemini') return false;
    try {
      const execRes = await chrome.scripting.executeScript({
        target: { tabId: targetTabId },
        world: 'MAIN',
        func: async () => {
          const waitMs = (ms: number) => new Promise((r) => setTimeout(r, ms));
          try {
            const g = globalThis as unknown as {
              __geminiPermissionsPageBridge?: { pulse?: () => void };
              ng?: { getComponent?: (el: Element) => Record<string, unknown> | null };
            };
            g.__geminiPermissionsPageBridge?.pulse?.();
            const editor = document.querySelector<HTMLElement>(
              'rich-textarea .ql-editor[contenteditable="true"], .ql-editor[contenteditable="true"]'
            );
            if (!editor) return false;
            const text = (editor.innerText || editor.textContent || '').replace(/\u200B/g, '').trim();
            if (!text) return true;

            // Sync MAIN-world Quill instance if attached to .ql-container
            const qlContainer = editor.closest('.ql-container') as
              | (HTMLElement & { __quill?: { update?: (source?: string) => void } })
              | null;
            qlContainer?.__quill?.update?.('user');

            editor.focus();
            editor.dispatchEvent(
              new InputEvent('input', {
                bubbles: true,
                composed: true,
                cancelable: false,
                inputType: 'insertFromPaste',
                data: text,
              })
            );
            await waitMs(120);

            const scope =
              document.querySelector('input-area-v2, .input-area-container, main') || document;
            const btns = Array.from(
              scope.querySelectorAll<HTMLButtonElement>(
                'button.send-button, button[aria-label*="プロンプトを送信"], button[aria-label*="送信"], button[aria-label*="Send" i]'
              )
            );
            for (const btn of btns) {
              const label = `${btn.getAttribute('aria-label') || ''} ${btn.getAttribute('mattooltip') || ''}`;
              if (
                btn.disabled ||
                btn.getAttribute('aria-disabled') === 'true' ||
                btn.classList.contains('disabled') ||
                btn.classList.contains('mat-mdc-button-disabled') ||
                /(?:音声|マイク|mic|voice|live|停止|stop)/i.test(label)
              ) {
                continue;
              }
              btn.click();
              await waitMs(250);
              const afterLen = (editor.innerText || editor.textContent || '')
                .replace(/\u200B/g, '')
                .trim().length;
              if (afterLen < Math.floor(text.length * 0.25)) return true;
            }

            // Fallback: Enter key in MAIN world
            editor.dispatchEvent(
              new KeyboardEvent('keydown', {
                key: 'Enter',
                code: 'Enter',
                keyCode: 13,
                which: 13,
                bubbles: true,
                cancelable: true,
                composed: true,
              })
            );
            await waitMs(250);
            const finalLen = (editor.innerText || editor.textContent || '')
              .replace(/\u200B/g, '')
              .trim().length;
            return finalLen < Math.floor(text.length * 0.25);
          } catch {
            return false;
          }
        },
      });
      return Boolean(execRes?.[0]?.result);
    } catch {
      return false;
    }
  };

  options?.onProgress?.('タブを開いています...');
  const prevActiveTabs = await chrome.tabs
    .query({ active: true, currentWindow: true })
    .catch(() => []);
  const prevActiveTabId = prevActiveTabs?.[0]?.id;

  const tab = await chrome.tabs.create({ url: targetUrl, active: false });
  if (!tab.id) {
    throw new Error('バックグラウンドタブの作成に失敗しました。');
  }

  try {
    await waitForTabComplete(tab.id, 22000);
    await sleep(1800);

    options?.onProgress?.('プロンプトを送信中...');
    const submitExec = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: runDomSubmitPromptInWebSession,
      args: [provider, prompt],
    });

    const submitPayload = submitExec?.[0]?.result;
    if (!submitPayload?.ok) {
      throw new Error(submitPayload?.error || 'Webセッションへのプロンプト送信に失敗しました。');
    }

    // If Isolated-World submit returned unverified on Gemini, immediately nudge MAIN-world Quill/Zone.js
    if (!submitPayload.submitVerified && provider === 'gemini') {
      const nudged = await runMainWorldGeminiSubmitNudge(tab.id);
      if (nudged) {
        submitPayload.submitVerified = true;
      }
    }

    // Poll from the Service Worker (immune to background-tab setTimeout throttling and long-pending executeScript)
    const POLL_INTERVAL_MS = 1500;
    const TOTAL_TIMEOUT_MS = 360_000;
    const NO_RESPONSE_TIMEOUT_MS = 90_000;
    const THINKING_NO_TEXT_TIMEOUT_MS = 240_000;

    const startTime = Date.now();
    let lastText = '';
    let stablePolls = 0;
    let consecutiveScriptErrors = 0;
    let responseText = '';
    let everSawGeneratingOrThinking = false;
    let lastDebugInfo = '';
    let recoverySubmitAttempted = false;
    let foregroundRescueAttempted = false;
    const minUnsentDraftChars = Math.min(24, Math.max(8, Math.floor(prompt.trim().length * 0.4)));

    while (Date.now() - startTime < TOTAL_TIMEOUT_MS) {
      await sleep(POLL_INTERVAL_MS);

      const elapsedMs = Date.now() - startTime;
      const elapsedSec = Math.round(elapsedMs / 1000);
      const tabInfo = await chrome.tabs.get(tab.id).catch(() => null);
      if (!tabInfo) {
        throw new Error('Webセッションのタブが閉じられたため生成を中断しました。');
      }

      let pollState: WebSessionPollState | undefined;
      try {
        const pollExec = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: runDomReadWebSessionState,
          args: [
            provider,
            submitPayload.initialCount,
            submitPayload.initialLastText,
            options?.requiredSentinel || '',
          ],
        });
        pollState = pollExec?.[0]?.result;
        consecutiveScriptErrors = 0;
      } catch (err) {
        consecutiveScriptErrors++;
        if (consecutiveScriptErrors >= 6) {
          throw new Error(
            `Webセッションの応答読み取りに失敗しました: ${err instanceof Error ? err.message : String(err)}`
          );
        }
        continue;
      }

      if (!pollState) continue;
      if (pollState.debugInfo) lastDebugInfo = pollState.debugInfo;
      if (!pollState.ok) {
        throw new Error(pollState.error || 'Webセッション経由での生成に失敗しました。');
      }

      if (pollState.isGenerating || pollState.isThinking) {
        everSawGeneratingOrThinking = true;
      }

      const draftStillSittingInComposer =
        !pollState.hasChatPath &&
        !pollState.hasModelResponse &&
        pollState.responseCount <= submitPayload.initialCount &&
        !pollState.isGenerating &&
        !pollState.isThinking &&
        (pollState.composerDraftLength ?? 0) >= minUnsentDraftChars;

      // Tier-2 Cold background-tab recovery (7.5s): re-hydrate + MAIN-world Quill/Zone.js nudge
      if (!recoverySubmitAttempted && elapsedMs >= 7_500 && draftStillSittingInComposer) {
        recoverySubmitAttempted = true;
        options?.onProgress?.('バックグラウンド送信を再試行中...');
        try {
          const nudged = await runMainWorldGeminiSubmitNudge(tab.id);
          if (nudged) {
            submitPayload.submitVerified = true;
          } else {
            const retryExec = await chrome.scripting.executeScript({
              target: { tabId: tab.id },
              func: runDomSubmitPromptInWebSession,
              args: [provider, prompt],
            });
            const retryPayload = retryExec?.[0]?.result;
            if (retryPayload?.ok) {
              submitPayload.submitMethod = retryPayload.submitMethod ?? submitPayload.submitMethod;
              submitPayload.submitVerified =
                Boolean(retryPayload.submitVerified) || Boolean(submitPayload.submitVerified);
            }
            if (!submitPayload.submitVerified) {
              const nudgedAfter = await runMainWorldGeminiSubmitNudge(tab.id);
              if (nudgedAfter) submitPayload.submitVerified = true;
            }
          }
        } catch {
          // Continue polling
        }
        continue;
      }

      // Tier-3 Foreground compositor wakeup rescue (16s): if background tab occlusion still blocked submission,
      // briefly focus the tab for 900ms to flush Blink compositor/Quill/Zone.js, click Send, and restore user's tab.
      if (
        recoverySubmitAttempted &&
        !foregroundRescueAttempted &&
        elapsedMs >= 16_000 &&
        draftStillSittingInComposer
      ) {
        foregroundRescueAttempted = true;
        options?.onProgress?.('タブを起床させて送信を完了しています...');
        try {
          await chrome.tabs.update(tab.id, { active: true }).catch(() => {});
          await sleep(450);
          const nudgedFg = await runMainWorldGeminiSubmitNudge(tab.id);
          if (nudgedFg) {
            submitPayload.submitVerified = true;
          } else {
            const fgExec = await chrome.scripting.executeScript({
              target: { tabId: tab.id },
              func: runDomSubmitPromptInWebSession,
              args: [provider, prompt],
            });
            const fgPayload = fgExec?.[0]?.result;
            if (fgPayload?.ok && fgPayload.submitVerified) {
              submitPayload.submitVerified = true;
            }
          }
          await sleep(350);
        } catch {
          // Ignore
        } finally {
          if (typeof prevActiveTabId === 'number' && prevActiveTabId !== tab.id) {
            await chrome.tabs.update(prevActiveTabId, { active: true }).catch(() => {});
          }
        }
        continue;
      }

      if (foregroundRescueAttempted && elapsedMs >= 32_000 && draftStillSittingInComposer) {
        const diag = [
          `method=${submitPayload.submitMethod ?? 'unknown'}`,
          `verified=${String(submitPayload.submitVerified ?? false)}`,
          lastDebugInfo,
        ]
          .filter(Boolean)
          .join(', ');
        throw new Error(
          `Webセッションの入力欄からプロンプトを送信できませんでした（モデル利用上限や確認表示をご確認ください${diag ? ` / ${diag}` : ''}）。`
        );
      }

      const preCheck = evaluateWebSessionPollDecision({
        provider,
        pollState,
        initialCount: submitPayload.initialCount,
        requireScriptKeys: Boolean(options?.requireScriptKeys),
        requiredSentinel: options?.requiredSentinel,
        stablePolls,
        elapsedMs,
      });
      const txt = preCheck.effectiveText;
      if (!txt) {
        const activelyThinking = Boolean(pollState.isGenerating || pollState.isThinking);
        options?.onProgress?.(
          activelyThinking
            ? `思考・応答準備中 (${elapsedSec}秒)`
            : `応答待機中 (${elapsedSec}秒)`
        );
        const noTextLimitMs =
          activelyThinking || everSawGeneratingOrThinking
            ? THINKING_NO_TEXT_TIMEOUT_MS
            : NO_RESPONSE_TIMEOUT_MS;
        if (elapsedMs >= noTextLimitMs) {
          const diag = [
            `method=${submitPayload.submitMethod ?? 'unknown'}`,
            `verified=${String(submitPayload.submitVerified ?? false)}`,
            lastDebugInfo,
          ]
            .filter(Boolean)
            .join(', ');
          throw new Error(
            `Webセッションからの応答が開始されませんでした（タイムアウト${diag ? ` / ${diag}` : ''}）。`
          );
        }
        continue;
      }

      if (txt === lastText) {
        stablePolls++;
      } else {
        lastText = txt;
        stablePolls = 0;
      }

      options?.onProgress?.(
        pollState.isGenerating
          ? `応答生成中 ${txt.length.toLocaleString()}文字 (${elapsedSec}秒)`
          : `応答確認中 ${txt.length.toLocaleString()}文字 (${elapsedSec}秒)`
      );

      const decision = evaluateWebSessionPollDecision({
        provider,
        pollState,
        initialCount: submitPayload.initialCount,
        requireScriptKeys: Boolean(options?.requireScriptKeys),
        requiredSentinel: options?.requiredSentinel,
        stablePolls,
        elapsedMs,
      });
      if (decision.shouldAccept) {
        responseText = decision.effectiveText;
        break;
      }
    }

    if (!responseText) {
      const trimmedLast = (lastText || '').trim();
      const canSalvageJson = Boolean(options?.requireScriptKeys) && trimmedLast.includes('{') && trimmedLast.length >= 120;
      const canSalvageText = !options?.requireScriptKeys && trimmedLast.length >= 80;
      if (canSalvageJson || canSalvageText) {
        responseText = trimmedLast;
      } else {
        const diag = [
          `len=${trimmedLast.length}`,
          `stable=${stablePolls}`,
          lastDebugInfo,
        ]
          .filter(Boolean)
          .join(', ');
        throw new Error(
          `Webセッションからの応答待機がタイムアウトしました（${diag}）。`
        );
      }
    }

    // Best-effort: add newly created Gemini script chat to the designated notebook (e.g. "agentcast")
    // Guarded by a hard 15s timeout so notebook UI changes can never block returning the script.
    if (provider === 'gemini' && options?.notebookName) {
      try {
        options?.onProgress?.(`「${options.notebookName}」ノートブックに整理中...`);
        await sleep(1200);
        const latestTab = await chrome.tabs.get(tab.id).catch(() => null);
        const chatIdHint = extractGeminiChatIdFromUrl(latestTab?.url);
        const nbExec = await Promise.race([
          chrome.scripting.executeScript({
            target: { tabId: tab.id },
            func: runDomOrganizeCurrentGeminiChatToNotebook,
            args: [options.notebookName, chatIdHint],
          }),
          sleep(15_000).then(() => null),
        ]);
        const nbPayload = nbExec?.[0]?.result;
        if (!nbPayload?.ok) {
          console.warn(
            '[agentCast] Failed to add script chat to Gemini notebook:',
            nbPayload?.error || 'timed out'
          );
        } else {
          await sleep(500);
        }
      } catch (err) {
        console.warn('[agentCast] Gemini notebook organization warning:', err);
      }
    }

    return responseText;
  } finally {
    await chrome.tabs.remove(tab.id).catch(() => {});
  }
}

export async function organizePastGeminiScriptsToNotebook(
  notebookName = AGENTCAST_NOTEBOOK_NAME
): Promise<GeminiNotebookOrganizeResult> {
  if (__AGENTCAST_TARGET__ !== 'main') {
    throw new Error('Gemini ノートブック整理は個人用（mainブランチ）ビルド専用です。');
  }

  const tab = await chrome.tabs.create({ url: 'https://gemini.google.com/app', active: false });
  if (!tab.id) {
    throw new Error('バックグラウンドタブの作成に失敗しました。');
  }

  try {
    await waitForTabComplete(tab.id, 25000);
    await sleep(2200);

    const execResults = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: runDomOrganizePastGeminiScriptsToNotebook,
      args: [notebookName, 200],
    });

    const payload = execResults?.[0]?.result;
    if (!payload) {
      throw new Error('Gemini ノートブック整理スクリプトの実行結果を取得できませんでした。');
    }
    if (!payload.ok) {
      throw new Error(payload.error || 'Gemini ノートブックの整理に失敗しました。');
    }
    await sleep(600);
    return payload;
  } finally {
    await chrome.tabs.remove(tab.id).catch(() => {});
  }
}

export async function generateScriptViaWebSession(
  provider: 'chatgpt' | 'gemini',
  items: FeedItem[],
  settings: ExtensionSettings,
  promptOpts?: ScriptPromptOptions,
  onProgress?: (detail: string) => void
): Promise<{ title: string; subtitle: string; chapters: EpisodeChapter[] }> {
  const prompt = buildPodcastScriptPrompt(items, settings, promptOpts);
  const responseText = await runPromptViaWebSession(provider, prompt, {
    ...(provider === 'gemini' ? { notebookName: AGENTCAST_NOTEBOOK_NAME } : {}),
    requireScriptKeys: true,
    onProgress,
  });
  return parseGeneratedScriptJson(responseText, items, settings);
}
