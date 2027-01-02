import { splitChapterTurnsForGeminiTts } from '../src/providers/gemini-api';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  buildDossierMarkdownFromScript,
  buildSinglePassDeepDivePrompt,
  DOSSIER_SENTINEL,
  SCENESCRIPT_SENTINEL,
  buildStage1DossierPrompt,
  buildStage2RepairPrompt,
  buildStage2SceneScriptPrompt,
  extractStage1Dossier,
  parseAndValidateSceneScriptResponse,
} from '../src/deep-dive/prompts';
import {
  convertSceneScriptToPodcastChapters,
  createSampleDeepDiveScript,
  hydrateSceneScriptTiming,
  sanitizeSpokenTextForTts,
  validateSceneScript,
} from '../src/deep-dive/scene-script';
import {
  evaluateWebSessionPollDecision,
  isAgentCastScriptText,
} from '../src/providers/personal-only/web-llm-bridge';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

describe('Deep Dive Video Studio — SceneScript schema, 2-stage prompts & rams-braun-ui compliance', () => {
  it('validates the built-in 5-primitive sample SceneScript and auto-prefixes [Deep Dive]', () => {
    const sample = createSampleDeepDiveScript('dd-test-1');
    sample.episodeMeta.title = 'MCP Streamable HTTPの変遷';
    const res = validateSceneScript(sample);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.episodeMeta.title).toBe('[Deep Dive] MCP Streamable HTTPの変遷');
    const types = new Set(res.data.scenes.map((s) => s.type));
    expect(types.has('arch_flow')).toBe(true);
    expect(types.has('code_morph')).toBe(true);
    expect(types.has('source_spotlight')).toBe(true);
    expect(types.has('tradeoff_matrix')).toBe(true);
    expect(types.has('trace_log')).toBe(true);
  });

  it('catches cross-reference errors, code line/column overflows, and column mismatches', () => {
    const broken = createSampleDeepDiveScript('dd-broken');
    const codeScene = broken.scenes.find((s) => s.type === 'code_morph')!;
    if (codeScene.type === 'code_morph') {
      codeScene.snapshots[0].code = Array.from({ length: 24 }, (_, i) => `const x${i} = 1;`).join('\n');
    }
    broken.beats[0].sceneId = 'non-existent-scene';

    const res = validateSceneScript(broken);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.issues.some((i) => i.includes('max 22'))).toBe(true);
    expect(res.issues.some((i) => i.includes('non-existent-scene'))).toBe(true);
  });

  it('hydrates 30fps timings aligned to measured chapter audio durations and formats YouTube chapters', () => {
    const sample = createSampleDeepDiveScript('dd-hydrate');
    const hydrated = hydrateSceneScriptTiming(sample, {
      'ch-01': 10,
      'ch-02': 30,
      'ch-03': 20,
      'ch-04': 12,
    });

    // 72 seconds * 30 fps = ~2160 frames
    expect(hydrated.totalDurationSec).toBeGreaterThanOrEqual(71);
    expect(hydrated.totalDurationSec).toBeLessThanOrEqual(73);
    expect(hydrated.script.beats[0].timing?.startFrame).toBe(0);
    expect(hydrated.youtubeDescription).toContain('【チャプター】\n00:00 旧HTTP+SSEと常駐コネクションの壁');
    expect(hydrated.youtubeDescription).toContain('【参照リンク】');

    const chapters = convertSceneScriptToPodcastChapters(hydrated.script, {
      hostAName: 'カイ',
      hostBName: 'ミオ',
    });
    expect(chapters.length).toBe(4);
    expect(chapters[0].turns[0].speaker).toBe('HostB'); // mio
  });

  it('sanitizes spokenText for TTS and parses Stage 1 Dossier & Stage 2 SceneScript sentinels', () => {
    expect(sanitizeSpokenTextForTts('`Mcp-Session-Id` を https://example.com/mcp -> 返却')).toBe(
      'Mcp-Session-Id を 公式URL から 返却'
    );

    const p1 = buildStage1DossierPrompt({
      keyword: 'eBPF XDP',
      focusAngle: 'パケット処理経路と検証器の制約',
    });
    expect(p1).toContain(DOSSIER_SENTINEL);

    const dossier = extractStage1Dossier(`${'# Technical Dossier: eBPF XDP\n' + '詳細解説テキスト。'.repeat(20)}\n${DOSSIER_SENTINEL}`);
    expect(dossier).not.toContain(DOSSIER_SENTINEL);

    const p2 = buildStage2SceneScriptPrompt({
      keyword: 'eBPF XDP',
      dossierMarkdown: dossier,
      episodeId: 'dd-ebpf',
      recordedAtIso: '2026-12-29T15:00:00Z',
    });
    expect(p2).toContain(SCENESCRIPT_SENTINEL);

    const sampleJson = JSON.stringify(createSampleDeepDiveScript('dd-ebpf'));
    const parsed = parseAndValidateSceneScriptResponse(`\`\`\`json\n${sampleJson}\n\`\`\`\n${SCENESCRIPT_SENTINEL}`);
    expect(parsed.ok).toBe(true);

    const repairPrompt = buildStage2RepairPrompt('{"schemaVersion":"1.0"}', ['beats[] must contain at least 3 beats.']);
    expect(repairPrompt).toContain('beats[] must contain at least 3 beats.');
  });

  it('waits for requiredSentinel in Web Gemini polling and recognizes Deep Dive chats for notebook organization', () => {
    const sampleJson = JSON.stringify(createSampleDeepDiveScript('dd-nb'));
    expect(isAgentCastScriptText(sampleJson)).toBe(true);

    const partialDecision = evaluateWebSessionPollDecision({
      provider: 'gemini',
      pollState: {
        ok: true,
        responseText: '# Technical Dossier: Partial output without sentinel',
        hasCompleteJson: false,
        isGenerating: false,
        hasCompletionUi: true,
        responseCount: 1,
        hasModelResponse: true,
        hasChatPath: true,
      },
      initialCount: 0,
      requireScriptKeys: false,
      requiredSentinel: DOSSIER_SENTINEL,
      stablePolls: 3,
      elapsedMs: 10_000,
    });
    expect(partialDecision.shouldAccept).toBe(false);

    const completeDecision = evaluateWebSessionPollDecision({
      provider: 'gemini',
      pollState: {
        ok: true,
        responseText: `# Technical Dossier: Complete\n${DOSSIER_SENTINEL}`,
        hasCompleteJson: false,
        isGenerating: false,
        hasCompletionUi: true,
        responseCount: 1,
        hasModelResponse: true,
        hasChatPath: true,
      },
      initialCount: 0,
      requireScriptKeys: false,
      requiredSentinel: DOSSIER_SENTINEL,
      stablePolls: 1,
      elapsedMs: 12_000,
    });
    expect(completeDecision.shouldAccept).toBe(true);
  });

  it('enforces rams-braun-ui rules across deepdive.css and DeepDiveApp.tsx', () => {
    const cssPath = path.resolve(rootDir, 'src/entrypoints/deepdive/deepdive.css');
    const css = fs.readFileSync(cssPath, 'utf8');
    expect(css).not.toMatch(/#(?:ffffff|fff|000000|000)\b/i);
    expect(css).not.toContain('999px');
    expect(css).not.toMatch(/font-weight:\s*(600|700|800|900|bold)\b/i);
    expect(css).not.toMatch(/text-transform:\s*uppercase\b/i);
    expect(css).toContain('font-variant-numeric: tabular-nums');
    expect(css).toContain('prefers-reduced-motion: reduce');

    const emojiPattern = /[\u{1F300}-\u{1FAFF}\u23E9-\u23FA\u23F3\u26A0\u2705]/u;
    const tsx = fs.readFileSync(
      path.resolve(rootDir, 'src/entrypoints/deepdive/DeepDiveApp.tsx'),
      'utf8'
    );
    expect(tsx.match(emojiPattern)).toBeNull();
  });

  it('enforces unique sceneIds, non-empty monotonic chapters, safe null snapshot handling, and zero-drift chapter frame totals', () => {
    const dup = createSampleDeepDiveScript('dd-dup');
    dup.scenes.push({ ...dup.scenes[0] });
    expect(validateSceneScript(dup).ok).toBe(false);

    const nullSnap = createSampleDeepDiveScript('dd-null-snap');
    const cm = nullSnap.scenes.find((s) => s.type === 'code_morph');
    if (cm && cm.type === 'code_morph') {
      (cm.snapshots as unknown[]) = [null];
    }
    const nullSnapRes = validateSceneScript(nullSnap);
    expect(nullSnapRes.ok).toBe(false);

    const outOfOrder = createSampleDeepDiveScript('dd-order');
    const firstChId = outOfOrder.chapters[0].chapterId;
    const secondChId = outOfOrder.chapters[1].chapterId;
    outOfOrder.beats[0].chapterId = secondChId;
    outOfOrder.beats[1].chapterId = firstChId;
    expect(validateSceneScript(outOfOrder).ok).toBe(false);

    // Zero rounding drift across 20 beats for a 200.3s chapter (expected exact 6009 frames at 30fps)
    const driftSample = createSampleDeepDiveScript('dd-drift');
    const ch0 = driftSample.chapters[0].chapterId;
    const ch1 = driftSample.chapters[1].chapterId;
    driftSample.chapters = [driftSample.chapters[0], driftSample.chapters[1]];
    const templateBeat = driftSample.beats[0];
    const secondTemplate = driftSample.beats.find((b) => b.chapterId === ch1) || driftSample.beats[2];
    driftSample.beats = [
      ...Array.from({ length: 20 }, (_, i) => ({
        ...templateBeat,
        beatId: `b-${i}`,
        chapterId: ch0,
      })),
      { ...secondTemplate, beatId: 'b-end', chapterId: ch1 },
    ];
    const hydrated = hydrateSceneScriptTiming(driftSample, { [ch0]: 200.3, [ch1]: 10.0 });
    const ch0Frames = hydrated.script.beats
      .filter((b) => b.chapterId === ch0)
      .reduce((sum, b) => sum + (b.timing?.durationInFrames || 0), 0);
    expect(ch0Frames).toBe(Math.round(200.3 * 30));
  });

  it('heals missing/snake_case/wrapped episodeMeta, overlong code_morph lines, string matrix cells, and Stage 2.5 partial patches', () => {
    const base = createSampleDeepDiveScript('dd-heal');
    // Simulate Turn 6 failure: schemaVersion present, episodeMeta missing, overlong code, HostA/ミオ speakers, string cells, out-of-order beat
    const llmPayload = {
      scene_script: {
        schemaVersion: '1.0',
        sources: [{ ref_id: 's1', title: 'Gemini 4 Leak Analysis', url: '<https://example.com/spec>' }],
        chapters: [
          { chapter_id: 'c1', title: '背景課題' },
          { chapter_id: 'c2', title: 'コードとトレードオフ' },
          { chapter_id: 'c-unused', title: '未使用チャプター' },
        ],
        scenes: [
          {
            scene_id: 'arch1',
            type: 'ArchFlow',
            nodes: [
              { id: 'n1', label: 'Client' },
              { id: 'n2', label: 'Server' },
            ],
          },
          {
            sceneId: 'spot1',
            type: 'source-spotlight',
            sourceRefId: 'missing-ref',
            verbatimQuote: 'Single endpoint stateless transport.',
          },
          {
            sceneId: 'trace1',
            type: 'trace_log',
            provenance: 'illustrative',
            entries: ['POST /mcp -> 200 OK', { headline: 'Retry with inputResponses', direction: 'req' }],
          },
          {
            sceneId: 'code1',
            type: 'code_morph',
            snapshots: [
              {
                snapshotId: 'sn1',
                code: Array.from(
                  { length: 26 },
                  (_, i) =>
                    `export const line_${i} = "${'x'.repeat(85)}"; // exceeds 76 chars and 22 lines`
                ).join('\n'),
              },
            ],
          },
          {
            sceneId: 'mat1',
            type: 'tradeoff_matrix',
            optionHeaders: ['旧方式', '新方式'],
            rows: [{ criterion: '状態管理', cells: ['Stateful SSE', 'Stateless POST'] }],
          },
        ],
        beats: [
          {
            chapterId: 'c2',
            speaker: 'HostA',
            spokenText: '後半チャプターのビートが先に来てしまっているケースを検証します。',
            subtitleText: 'コード変形の検証',
            sceneId: 'code1',
            visual: { sceneType: 'code_morph', snapshotId: 'unknown-snap', inspectorNote: '自動変換メモ' },
          },
          {
            chapterId: 'c1',
            speaker: 'ミオ',
            spokenText: '前半チャプターのビートです。アーキテクチャ全体を確認しましょう。',
            subtitleText: '全体構成の確認',
            sceneId: 'arch1',
            visual: { sceneType: 'arch_flow' },
          },
          {
            chapterId: 'c2',
            speaker: 'kai',
            spokenText: 'トレードオフ比較表とワイヤートレースを確認して判断基準をまとめます。',
            subtitleText: 'トレードオフ判断基準',
            sceneId: 'mat1',
            visual: { sceneType: 'tradeoff_matrix' },
          },
        ],
      },
    };

    const rawWithLeadingProseBrace = `承知しました。設定例 {"mode":"strict"} に従い出力します。\n\`\`\`json\n${JSON.stringify(llmPayload)}\n\`\`\`\n${SCENESCRIPT_SENTINEL}`;
    const parsed = parseAndValidateSceneScriptResponse(rawWithLeadingProseBrace, {
      fallbackMeta: {
        episodeId: 'dd-from-bg',
        keyword: 'Gemini 4 & MCP Architecture',
        focusAngle: '内部プロトコルと実装差分',
        recordedAt: '2026-12-30T00:00:00.000Z',
      },
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.script.episodeMeta.episodeId).toBe('dd-from-bg');
    expect(parsed.script.episodeMeta.keyword).toBe('Gemini 4 & MCP Architecture');
    expect(parsed.script.episodeMeta.title).toBe('[Deep Dive] Gemini 4 & MCP Architecture');
    // Unused chapter pruned and beats stable-sorted monotonically (c1 then c2)
    expect(parsed.script.chapters.map((c) => c.chapterId)).toEqual(['c1', 'c2']);
    expect(parsed.script.beats.map((b) => b.chapterId)).toEqual(['c1', 'c2', 'c2']);

    // Stage 2.5 stateless partial patch omitting episodeMeta, sources, chapters
    const partialStage25 = JSON.stringify({
      schemaVersion: '1.0',
      scenes: base.scenes,
      beats: base.beats,
    });
    const repaired = parseAndValidateSceneScriptResponse(`${partialStage25}\n${SCENESCRIPT_SENTINEL}`, {
      fallbackMeta: { episodeId: 'dd-25', keyword: 'Stateless Repair' },
      previousPartial: { sources: base.sources, chapters: base.chapters },
    });
    expect(repaired.ok).toBe(true);
    if (repaired.ok) {
      expect(repaired.script.episodeMeta.keyword).toBe('Stateless Repair');
    }

    // extractStage1Dossier uses lastIndexOf when sentinel is echoed in intro
    const echoedDossier = `注意: 末尾に ${DOSSIER_SENTINEL} を出力します。\n# Technical Dossier: Test\n${'詳細な一次仕様の分析記述。'.repeat(15)}\n${DOSSIER_SENTINEL}`;
    const body = extractStage1Dossier(echoedDossier);
    expect(body).toContain('# Technical Dossier: Test');
    expect(body).not.toContain(DOSSIER_SENTINEL);
  });
});

describe('Gemini TTS chapter chunking for Deep Dive', () => {
  it('keeps normal chapters as 1 single request and caps huge chapters (>2200 chars) to at most 3 chunks', () => {
    const normalChapter = {
      id: 'ch01',
      index: 0,
      title: '通常チャプター',
      summary: 'test',
      sourceItems: [],
      durationSec: 120,
      hasAudioBlob: false,
      turns: Array.from({ length: 10 }, (_, i) => ({
        id: `b${i + 1}`,
        speaker: (i % 2 === 0 ? 'HostA' : 'HostB') as 'HostA' | 'HostB',
        speakerName: i % 2 === 0 ? 'カイ' : 'ミオ',
        text: `字幕${i + 1}`,
        spokenText: '通常のポッドキャスト発話テキストです。'.repeat(4),
      })),
    };
    expect(splitChapterTurnsForGeminiTts(normalChapter)).toHaveLength(1);

    const hugeChapter = {
      ...normalChapter,
      turns: Array.from({ length: 24 }, (_, i) => ({
        id: `h${i + 1}`,
        speaker: (i % 2 === 0 ? 'HostA' : 'HostB') as 'HostA' | 'HostB',
        speakerName: i % 2 === 0 ? 'カイ' : 'ミオ',
        text: `字幕${i + 1}`,
        spokenText: 'これは非常に長いDeep Dive解説チャプターのテスト発話です。'.repeat(10),
      })),
    };
    const chunks = splitChapterTurnsForGeminiTts(hugeChapter);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(chunks.length).toBeLessThanOrEqual(3);
    expect(chunks.reduce((s, c) => s + c.turns.length, 0)).toBe(24);
  });
});

describe('Unified 1-Pass Deep Dive Pipeline & Structural Self-Healing (v0.11.5)', () => {
  it('builds a single-pass JSON prompt and renders a complete 5-section Technical Dossier Markdown from SceneScript', () => {
    const prompt = buildSinglePassDeepDivePrompt({
      keyword: 'pstack skill',
      focusAngle: '設計思想 使い方',
      episodeId: 'dd-pstack-1',
      recordedAtIso: '2027-01-02T01:20:00.000Z',
    });
    expect(prompt).toContain('pstack skill');
    expect(prompt).toContain('"dossier"');
    expect(prompt).toContain('"episodeMeta"');

    const sample = createSampleDeepDiveScript('dd-pstack-1');
    const md = buildDossierMarkdownFromScript(sample, {
      dossier: {
        coreProblem: 'GDBベースの旧pstackはSIGSTOPによる長時間フリーズを招く',
        designShift: 'eu-stack / eBPFプロファイリングへの段階的エスカレーションSkill化',
        operationalGotchas: ['debuginfo未導入環境ではシンボル解決が欠落する'],
        decisionSummary: '本番レイテンシ要件が厳しい環境ではeBPF優先、死活調査時のみeu-stackを使う',
      },
    });
    expect(md).toContain('# Technical Dossier:');
    expect(md).toContain('## 1. 解決する本質的課題と設計思想');
    expect(md).toContain('## 2. 論理アーキテクチャと実行・通信トレース');
    expect(md).toContain('## 3. 一次ソース証跡リスト');
    expect(md).toContain('## 4. 実装コード・コマンド比較スナップショット');
    expect(md).toContain('## 5. トレードオフ比較と運用・実践の勘所');
    expect(md).toContain('SIGSTOPによる長時間フリーズ');
  });

  it('heals object-keyed scenes, C/CLI language tags, nested chapters[].turns, and 2-beat payloads without failing validation', () => {
    const quirkyLlmJson = JSON.stringify({
      scenes: {
        code_morph: {
          filePath: 'stack_probe.c',
          language: 'c',
          code: 'int main() { return 0; }',
        },
      },
      chapters: [
        {
          title: 'pstackの基本設計',
          turns: [
            {
              speaker: 'HostA',
              text: 'RHEL系pstackとeu-stackの違い',
              spokenText: 'RHEL系のpstackは内部でGDBを起動するため全スレッド停止が長引きやすい点に注意が必要です。',
            },
            {
              speaker: 'HostB',
              text: '本番環境での安全な使い方',
              spokenText: 'なるほど、だからこそ軽量なeu-stackやeBPFと使い分けるSkill設計が重要になるのですね。',
            },
          ],
        },
      ],
    });

    const res = parseAndValidateSceneScriptResponse(quirkyLlmJson, {
      fallbackMeta: {
        episodeId: 'dd-heal-test',
        keyword: 'pstack skill',
        focusAngle: '設計思想 使い方',
        recordedAt: '2027-01-02T01:22:00.000Z',
      },
    });

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.script.episodeMeta.keyword).toBe('pstack skill');
      expect(res.script.chapters.length).toBeGreaterThanOrEqual(2);
      expect(res.script.beats.length).toBeGreaterThanOrEqual(3);
      expect(res.script.scenes[0].type).toBe('code_morph');
    }
  });
});
