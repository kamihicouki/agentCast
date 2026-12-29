import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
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
});
