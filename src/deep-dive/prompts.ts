import { parseJsonObjectWithRepair, repairJsonObjectText } from '../providers/json-repair';
import type { FeedItem } from '../shared/types';
import {
  MAX_CODE_LINE_CHARS,
  MAX_CODE_LINES,
  normalizeLlmSceneScriptPayload,
  validateSceneScript,
  type SceneScript,
  type SceneScriptFallbackMeta,
} from './scene-script';

export const DOSSIER_SENTINEL = '<<<END_TECHNICAL_DOSSIER>>>';
export const SCENESCRIPT_SENTINEL = '<<<END_SCENESCRIPT_JSON>>>';

export interface Stage1DossierPromptInput {
  keyword: string;
  focusAngle?: string;
  seedItems?: Pick<FeedItem, 'title' | 'url' | 'content'>[];
  currentDateIso?: string;
}

export function buildStage1DossierPrompt(input: Stage1DossierPromptInput): string {
  const currentDate = (input.currentDateIso || new Date().toISOString()).slice(0, 10);
  const focusAngle =
    (input.focusAngle || '').trim() ||
    '解決する本質的課題、内部アーキテクチャ・プロトコル挙動、最小実装コード差分、本番運用時の罠と選定判断基準';

  const seedSection =
    input.seedItems && input.seedItems.length > 0
      ? input.seedItems
          .map(
            (item, idx) =>
              `[Seed ${idx + 1}] ${item.title}\nURL: ${item.url}\n抜粋:\n${item.content.slice(0, 3600)}`
          )
          .join('\n\n')
      : '指定なし（最新の公式仕様書・RFC・公式GitHubリポジトリ・信頼できる一次技術記事に基づいて調査・整理すること）';

  return [
    'あなたはシニアWeb/インフラエンジニア向けの技術調査アナリストです。',
    '以下の対象キーワードについて、公式仕様書・RFC・公式GitHub・一次技術情報に基づき、解説動画の設計原稿となる「Technical Dossier（技術調査書）」を作成してください。',
    '',
    '【調査対象】',
    `- キーワード: ${input.keyword.trim()}`,
    `- 深堀り観点: ${focusAngle}`,
    `- 基準日: ${currentDate}`,
    '- 初期コンテキスト / 参照元シード:',
    seedSection,
    '',
    '【絶対遵守ルール】',
    '1. 表面的なキャッチコピーや初心者向けの曖昧な比喩は省き、プロトコル挙動・データフロー・API境界・障害モードを具体的に記述すること。',
    '2. 記憶や推測で存在しないURL・ヘッダ名・設定値を捏造しないこと。確実な公式ドキュメントURLと仕様記述のみを記録すること。',
    `3. セクション4のコードスナップショットは、1080p動画画面にスクロールなしで収めるため「各スナップショット最大${MAX_CODE_LINES}行以内・1行あたり半角${MAX_CODE_LINE_CHARS}文字以内」を厳守すること。`,
    `4. 全セクションを出力し終えたら、最終行に必ず ${DOSSIER_SENTINEL} とだけ出力すること。`,
    '',
    '【出力フォーマット（以下の5セクション見出しを厳守）】',
    `# Technical Dossier: ${input.keyword.trim()}`,
    '',
    '## 1. 解決する本質的課題（Why & Historical Pain）',
    '- 従来手法・旧バージョンは何が限界だったのか（コネクション管理、スケール阻害要因、レイテンシ、運用負荷など具体的に2〜3点）',
    '- この技術が採用したコアの設計転換（1〜2文で断言）',
    '',
    '## 2. 論理アーキテクチャと通信・状態遷移（ArchFlow & Trace 素材）',
    '- Zones（最大3つの論理境界レーン、例: Client / Edge / Server）',
    '- Nodes（2〜8個。各ノードの ID, 表示名22文字以内, 役割サブラベル28文字以内, 種別[client|service|worker|store|queue|external], 所属Zone）',
    '- Edges（各エッジの from -> to, プロトコル/操作ラベル18文字以内, 実線/破線）',
    '- Wire/Execution Trace（時系列の通信またはCLI実行ステップ 3〜6件。実測ログなら CAPTURED、仕様に基づく再現例なら ILLUSTRATIVE と明記し、実際のヘッダ名・メソッド名・ステータスコード・主要ペイロードを含める）',
    '',
    '## 3. 一次ソース証跡リスト（SourceSpotlight 素材）',
    '最低2件の一次ソースを以下の形式で列挙：',
    `- [src-1] タイトル | 種別(official_docs / rfc_spec / github_repo / github_pr_issue / benchmark_article) | https://... | ${currentDate}`,
    '  - セクション見出し: （該当箇所の章・節タイトル）',
    '  - 原文抜粋(verbatimQuote, 320文字以内): （仕様の要件や核心部分を抜粋）',
    '  - 要点箇条書き(highlights, 2点): （画面カードに表示する短い技術要点2行）',
    '',
    '## 4. 実装コード比較スナップショット（CodeMorph 素材）',
    '- 対象ファイルパス想定と言語(typescript/python/go/rust/bash/json/yaml/sql/http)・ランタイムタグ',
    `- Snapshot A（旧方式 / 素朴な実装 / 最小構成）: ${MAX_CODE_LINES}行以内・1行${MAX_CODE_LINE_CHARS}文字以内のコードと注目行番号レンジ`,
    `- Snapshot B（新方式 / 本番推奨実装 / エッジケース対策後）: Snapshot Aからの差分が分かる${MAX_CODE_LINES}行以内・1行${MAX_CODE_LINE_CHARS}文字以内のコードと注目行番号レンジ`,
    '',
    '## 5. トレードオフ比較表と本番運用の罠（TradeoffMatrix & Gotchas 素材）',
    '- 比較対象カラム（2〜4個の選択肢）',
    '- 比較評価軸（3〜5行：各選択肢の具体的挙動と advantage / caution / neutral 判定）',
    '- 本番投入時の罠（Gotchas / アンチパターン 2〜3点）',
    '- Decision Rule（110文字以内：どの定量条件または運用要件で選定が切り替わるかの判断基準）',
    '',
    DOSSIER_SENTINEL,
  ].join('\n');
}

export interface Stage2SceneScriptPromptInput {
  keyword: string;
  focusAngle?: string;
  dossierMarkdown: string;
  episodeId: string;
  recordedAtIso: string;
  hostAName?: string;
  hostBName?: string;
}

export function buildStage2SceneScriptPrompt(input: Stage2SceneScriptPromptInput): string {
  const hostA = input.hostAName || 'カイ';
  const hostB = input.hostBName || 'ミオ';
  const kw = input.keyword.trim();
  const focus = (input.focusAngle || '内部構造・コード実装・運用トレードオフの深堀り').trim();
  const prefilledMeta = JSON.stringify({
    episodeId: input.episodeId,
    keyword: kw,
    focusAngle: focus,
    title: `[Deep Dive] ${kw} — 内部設計と運用トレードオフ`,
    recordedAt: input.recordedAtIso,
    fps: 30,
    width: 1920,
    height: 1080,
    theme: 'dark_chassis',
  });

  return [
    'あなたはエンジニア向け技術解説番組「agentCast Deep Dive」のテクニカルディレクター兼スクリプトライターです。',
    '以下の「Technical Dossier」を事実根拠として、1920x1080動画レンダラ用の SceneScript（schemaVersion: "1.0"）JSONを生成してください。',
    '',
    '【入力 Technical Dossier】',
    input.dossierMarkdown.trim(),
    '',
    '【必須トップレベル episodeMeta オブジェクト（title のみ内容に合わせて具体化し、全キーを必ず episodeMeta 内に保持すること）】',
    `"episodeMeta": ${prefilledMeta}`,
    '',
    '【話者ペルソナと掛け合い規約】',
    `- "kai"（${hostA} / ARCHITECT）: 内部アーキテクチャ・仕様の意図・コード差分の勘所を論理的に解説する設計・実装担当。`,
    `- "mio"（${hostB} / REVIEWER）: 本番インフラ運用・オートスケール・障害切り分け・移行コストの観点から鋭い疑問やエッジケースをぶつけるレビュアー。`,
    '- 禁止事項: 「すごいですね！」「勉強になります！」といった情報量ゼロの相槌や初心者向けの前置きは一切入れず、全Beatで技術論点を前進させること。',
    '',
    '【Dual-Mode（映像＋音声両立）ライティング規約】',
    '- 画面を見ている時は視覚フォーカスと発話が一致し、移動中に耳だけで聴いても意味が100%通るように書くこと。',
    '- 禁止表現: 「これを見てください」「ここがこう変わります」のような指示代名詞のみの文。',
    '- 推奨表現: 「画面中央のEdge ProxyからWorkerへの経路では…」「コード7行目の分岐を見ると…」のように視覚位置と技術要素名をセットで言語化すること。',
    '- spokenText（1発話 90〜230文字）: TTSで自然に読み上げられる日本語（生のhttps:// URLやバッククォート記号は含めない）。',
    '- subtitleText（1発話 36〜84文字）: spokenTextの丸写しではなく、1.5〜2倍速視聴時に一目で結論とキーワードが掴める高密度な要約字幕。',
    '',
    '【5大シーンコンポーネント演出ルール】',
    '1. トップレベルは必ず { "schemaVersion": "1.0", "episodeMeta": {...}, "sources": [...], "chapters": [...], "scenes": [...], "beats": [...] } とし、"sceneScript" 等のラッパーオブジェクトで囲まないこと。文字列値の中に ```（三連バッククォート）を含めないこと。',
    '2. chapters は 4〜5個（01: 従来の課題 → 02: 内部メカニズムと一次仕様 → 03: コード実装とBefore/After変形 → 04: 運用上の罠とトレードオフ判断）、beats は合計 12〜20 Beats で chapters の順番通りに構成すること。',
    '3. scenes[] には arch_flow, source_spotlight, trace_log, code_morph, tradeoff_matrix の5種類すべてを最低1つずつ定義し、beats[] からは sceneId と visual の状態のみを参照すること。',
    `4. code_morph の各 snapshots[].code は必ず ${MAX_CODE_LINES}行以内・1行${MAX_CODE_LINE_CHARS}文字以内に収め、tabLabel を付与し、focusLineRanges は [[開始行, 終了行]]（1始まり）で指定すること。`,
    '5. source_spotlight には sourceRefId（sources[].refId と一致）, sectionHeading, verbatimQuote, highlights（2〜3行の要点配列）, regions（xPct/yPct/wPct/hPct）を含めること。',
    '6. tradeoff_matrix の各 rows[].cells の要素数は optionHeaders の要素数（2〜4列）と完全一致させ、visibleRowIds で段階的に行を開示し、最終Beatで showDecisionRule: true にすること。',
    '7. trace_log の provenance は "CAPTURED" または "ILLUSTRATIVE" とし、layout は "protocol_exchange" または "terminal_stream" とすること。',
    '',
    '【JSONスキーマ構造（全キー名・camelCaseを厳守）】',
    '{',
    '  "schemaVersion": "1.0",',
    `  "episodeMeta": ${prefilledMeta},`,
    '  "sources": [{ "refId": "src-1", "title": "...", "url": "https://...", "kind": "official_docs | rfc_spec | github_repo | github_pr_issue | benchmark_article", "accessedDate": "YYYY-MM-DD" }],',
    '  "chapters": [{ "chapterId": "ch-01", "indexLabel": "01", "title": "..." }],',
    '  "scenes": [',
    '    { "sceneId": "sc-arch", "type": "arch_flow", "title": "...", "direction": "LR", "zones": [{"zoneId":"z1","label":"..."}], "nodes": [{"nodeId":"n1","label":"...","sublabel":"...","kind":"client|service|worker|store|queue|external","zoneId":"z1"}], "edges": [{"edgeId":"e1","from":"n1","to":"n2","protocolLabel":"...","style":"solid|dashed"}] },',
    '    { "sceneId": "sc-spot", "type": "source_spotlight", "sourceRefId": "src-1", "sectionHeading": "...", "verbatimQuote": "...", "highlights": ["...", "..."], "regions": [{"regionId":"reg-1","label":"...","xPct":6,"yPct":28,"wPct":88,"hPct":54}] },',
    '    { "sceneId": "sc-trace", "type": "trace_log", "title": "...", "provenance": "ILLUSTRATIVE", "layout": "protocol_exchange", "actors": ["Client", "Server"], "entries": [{"entryId":"tr-1","timestampLabel":"+0ms","direction":"req|res|err|info","headline":"...","payload":"..."}] },',
    '    { "sceneId": "sc-code", "type": "code_morph", "filePath": "...", "language": "typescript", "runtimeTag": "...", "snapshots": [{"snapshotId":"snap-1","tabLabel":"...","code":"..."}] },',
    '    { "sceneId": "sc-mat", "type": "tradeoff_matrix", "title": "...", "optionHeaders": ["案A", "案B", "案C"], "rows": [{"rowId":"r-1","criterion":"...","cells":[{"text":"...","emphasis":"advantage|caution|neutral"},{"text":"...","emphasis":"neutral"},{"text":"...","emphasis":"advantage"}]}], "decisionRule": "..." }',
    '  ],',
    '  "beats": [',
    '    { "beatId": "beat-01", "chapterId": "ch-01", "speaker": "mio", "spokenText": "...", "subtitleText": "...", "sceneId": "sc-arch", "visual": { "sceneType": "arch_flow", "activeNodeIds": ["n1"], "activeEdgeIds": ["e1"], "packetFlow": true, "dimInactive": true, "callout": { "targetNodeId": "n1", "text": "..." } } },',
    '    { "beatId": "beat-02", "chapterId": "ch-02", "speaker": "kai", "spokenText": "...", "subtitleText": "...", "sceneId": "sc-spot", "visual": { "sceneType": "source_spotlight", "activeRegionId": "reg-1", "annotationText": "..." } },',
    '    { "beatId": "beat-03", "chapterId": "ch-02", "speaker": "mio", "spokenText": "...", "subtitleText": "...", "sceneId": "sc-trace", "visual": { "sceneType": "trace_log", "visibleEntryIds": ["tr-1"], "activeEntryId": "tr-1", "highlightTokens": ["..."] } },',
    '    { "beatId": "beat-04", "chapterId": "ch-03", "speaker": "kai", "spokenText": "...", "subtitleText": "...", "sceneId": "sc-code", "visual": { "sceneType": "code_morph", "snapshotId": "snap-1", "focusLineRanges": [[1, 5]], "inspectorNote": { "heading": "...", "points": ["..."] } } },',
    '    { "beatId": "beat-05", "chapterId": "ch-04", "speaker": "mio", "spokenText": "...", "subtitleText": "...", "sceneId": "sc-mat", "visual": { "sceneType": "tradeoff_matrix", "visibleRowIds": ["r-1"], "activeRowId": "r-1", "activeOptionIndex": 2, "showDecisionRule": true } }',
    '  ]',
    '}',
    '',
    `解説文は一切書かず、単一のJSONオブジェクトのみを出力し、最終行に ${SCENESCRIPT_SENTINEL} とだけ出力してください。`,
  ].join('\n');
}

export function buildStage2RepairPrompt(
  previousJsonText: string,
  issues: string[],
  fallbackMeta?: SceneScriptFallbackMeta
): string {
  const metaHint = fallbackMeta?.keyword
    ? `必須 episodeMeta 既定値: ${JSON.stringify({
        episodeId: fallbackMeta.episodeId || 'dd-repair',
        keyword: fallbackMeta.keyword,
        focusAngle: fallbackMeta.focusAngle || '内部構造・コード実装・運用トレードオフの深堀り',
        title: fallbackMeta.title || `[Deep Dive] ${fallbackMeta.keyword}`,
        recordedAt: fallbackMeta.recordedAt || new Date().toISOString(),
        fps: 30,
        width: 1920,
        height: 1080,
        theme: fallbackMeta.theme || 'dark_chassis',
      })}`
    : 'トップレベルには schemaVersion ("1.0"), episodeMeta ({ keyword, title, ... }), sources, chapters, scenes, beats の6キーすべてを必ず含めてください。';

  return [
    '以下の SceneScript（schemaVersion: "1.0"）JSON にスキーマ検証エラーが検出されました。',
    '',
    '【検出されたエラー一覧】',
    ...issues.map((iss, idx) => `${idx + 1}. ${iss}`),
    '',
    '【必須トップレベル構造】',
    metaHint,
    '',
    '【修正対象のJSON】',
    previousJsonText.slice(0, 90000),
    '',
    '【修正ルール】',
    `1. 指摘されたエラー箇所（コードの${MAX_CODE_LINES}行・${MAX_CODE_LINE_CHARS}文字超過の短縮、存在しないID参照の修正、比較テーブル列数の不一致、不足フィールドの補完など）を正確に修正し、他の技術内容は維持してください。`,
    '2. 部分的な差分パッチや「...」による省略は絶対に行わず、schemaVersion, episodeMeta, sources, chapters, scenes, beats をすべて含む完全な単一JSONオブジェクト（ラッパーキーなし）を出力してください。',
    `3. 解説文は一切書かず、修正済みの完全な SceneScript JSON のみを出力し、最終行に ${SCENESCRIPT_SENTINEL} とだけ出力してください。`,
  ].join('\n');
}

export function extractStage1Dossier(rawText: string): string {
  const cleaned = (rawText || '').trim();
  if (!cleaned) {
    throw new Error('Stage 1 技術調査 Dossier の応答が空でした。');
  }
  const lastIdx = cleaned.lastIndexOf(DOSSIER_SENTINEL);
  let body = (lastIdx >= 0 ? cleaned.slice(0, lastIdx) : cleaned).trim();
  if (body.length < 120 && lastIdx >= 0) {
    body = cleaned.split(DOSSIER_SENTINEL).join('').trim();
  } else if (body.includes(DOSSIER_SENTINEL)) {
    body = body.split(DOSSIER_SENTINEL).join('').trim();
  }
  if (body.length < 120) {
    throw new Error('Stage 1 技術調査 Dossier の内容が短すぎます。');
  }
  return body;
}

function scoreSceneScriptCandidateObject(obj: Record<string, unknown>): number {
  let target = obj;
  for (const k of ['sceneScript', 'scene_script', 'script', 'data', 'result', 'output', 'response']) {
    const inner = target[k];
    if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
      const rec = inner as Record<string, unknown>;
      if (Array.isArray(rec.scenes) || Array.isArray(rec.beats)) {
        target = rec;
        break;
      }
    }
  }
  let score = 0;
  if (Array.isArray(target.scenes) && target.scenes.length > 0) score += 40;
  if (Array.isArray(target.beats) && target.beats.length > 0) score += 40;
  if (Array.isArray(target.chapters) && target.chapters.length > 0) score += 10;
  if (Array.isArray(target.sources) && target.sources.length > 0) score += 5;
  if (
    (target.episodeMeta && typeof target.episodeMeta === 'object') ||
    (target.episode_meta && typeof target.episode_meta === 'object')
  ) {
    score += 10;
  }
  if (target.schemaVersion === '1.0') score += 5;
  return score;
}

export function extractRawJsonCandidate(rawText: string): string {
  const withoutSentinel = (rawText || '')
    .split(SCENESCRIPT_SENTINEL)
    .join('')
    .split(DOSSIER_SENTINEL)
    .join('')
    .trim();
  if (!withoutSentinel) return '';

  const candidates: string[] = [];
  const seen = new Set<string>();
  const push = (s: string) => {
    const t = s.trim();
    if (!t || !t.includes('{') || seen.has(t)) return;
    seen.add(t);
    candidates.push(t);
  };

  // 1. Line-anchored and non-greedy fenced blocks sorted longest-first
  const fencedBlocks: string[] = [];
  const lineFenceRe = /```(?:json)?[ \t]*\r?\n([\s\S]*?)(?:\r?\n[ \t]*```(?=[ \t]*(?:\r?\n|$))|$)/gi;
  let m: RegExpExecArray | null;
  while ((m = lineFenceRe.exec(withoutSentinel)) !== null) {
    if (m[1]?.includes('{')) fencedBlocks.push(m[1].trim());
  }
  const inlineFenceRe = /```(?:json)?\s*([\s\S]*?)```/gi;
  while ((m = inlineFenceRe.exec(withoutSentinel)) !== null) {
    if (m[1]?.includes('{')) fencedBlocks.push(m[1].trim());
  }
  fencedBlocks.sort((a, b) => b.length - a.length);
  fencedBlocks.forEach(push);

  // 2. Balanced top-level JSON objects across the entire response (skips leading prose `{...}`)
  let searchFrom = 0;
  let scanned = 0;
  while (scanned < 24) {
    const start = withoutSentinel.indexOf('{', searchFrom);
    if (start < 0) break;
    scanned++;
    let depth = 0;
    let inStr = false;
    let esc = false;
    let end = -1;
    for (let i = start; i < withoutSentinel.length; i++) {
      const ch = withoutSentinel[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    if (end > start) {
      push(withoutSentinel.slice(start, end + 1));
      searchFrom = end + 1;
    } else {
      push(withoutSentinel.slice(start));
      break;
    }
  }

  // 3. Outer first..last brace fallback
  const firstBrace = withoutSentinel.indexOf('{');
  const lastBrace = withoutSentinel.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    push(withoutSentinel.slice(firstBrace, lastBrace + 1));
  }

  let bestCandidate = candidates[0] || withoutSentinel;
  let bestScore = -1;
  for (const cand of candidates) {
    try {
      const parsed = JSON.parse(cand);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const sc = scoreSceneScriptCandidateObject(parsed as Record<string, unknown>);
        if (sc > bestScore) {
          bestScore = sc;
          bestCandidate = cand;
          if (sc >= 80) break;
        }
      }
    } catch {
      try {
        const repaired = JSON.parse(repairJsonObjectText(cand));
        if (repaired && typeof repaired === 'object' && !Array.isArray(repaired)) {
          const sc = scoreSceneScriptCandidateObject(repaired as Record<string, unknown>);
          if (sc > bestScore) {
            bestScore = sc;
            bestCandidate = cand;
          }
        }
      } catch {
        // Ignore unparseable fragment
      }
    }
  }

  return bestCandidate;
}

export interface ParseSceneScriptOptions {
  fallbackMeta?: SceneScriptFallbackMeta;
  previousPartial?: Record<string, unknown>;
}

export type ParseSceneScriptResult =
  | { ok: true; script: SceneScript; rawParsedObj?: Record<string, unknown> }
  | {
      ok: false;
      rawJsonText: string;
      issues: string[];
      partialObj?: Record<string, unknown>;
    };

export function parseAndValidateSceneScriptResponse(
  rawText: string,
  options?: ParseSceneScriptOptions
): ParseSceneScriptResult {
  const cleanedText = (rawText || '')
    .split(SCENESCRIPT_SENTINEL)
    .join('')
    .split(DOSSIER_SENTINEL)
    .join('')
    .trim();
  const candidate = extractRawJsonCandidate(cleanedText);
  if (!candidate || !candidate.includes('{')) {
    return {
      ok: false,
      rawJsonText: rawText || '',
      issues: ['応答から JSON オブジェクトを抽出できませんでした。'],
    };
  }

  let parsed: unknown = null;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    try {
      parsed = JSON.parse(repairJsonObjectText(candidate));
    } catch {
      try {
        parsed = parseJsonObjectWithRepair(cleanedText, {
          preferKeys: ['scenes', 'beats', 'episodeMeta', 'episode_meta', 'sceneScript', 'scene_script'],
        }).value;
      } catch (err) {
        return {
          ok: false,
          rawJsonText: candidate,
          issues: [`JSON構文エラー: ${err instanceof Error ? err.message : String(err)}`],
        };
      }
    }
  }

  const normalized = normalizeLlmSceneScriptPayload(parsed, options);
  const validated = validateSceneScript(normalized);
  if (!validated.ok) {
    const partialRecord =
      normalized && typeof normalized === 'object' && !Array.isArray(normalized)
        ? (normalized as Record<string, unknown>)
        : undefined;
    return {
      ok: false,
      rawJsonText: partialRecord ? JSON.stringify(partialRecord, null, 2) : candidate,
      issues: validated.issues,
      partialObj: partialRecord,
    };
  }

  return {
    ok: true,
    script: validated.data,
    rawParsedObj:
      parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : undefined,
  };
}


export interface SinglePassDeepDivePromptInput {
  keyword: string;
  focusAngle?: string;
  seedItems?: Pick<FeedItem, 'title' | 'url' | 'content'>[];
  episodeId: string;
  recordedAtIso: string;
  hostAName?: string;
  hostBName?: string;
}

/**
 * Unified 1-pass Deep Dive prompt (v0.11.5):
 * Leverages Gemini/ChatGPT's native web research & internal thinking to lock in structured
 * primary-source findings (`dossier`) and synthesize the 5-scene `SceneScript` JSON in ONE pass,
 * eliminating the 2-tab Markdown->JSON round-trip latency and DOM sentinel fragility.
 */
export function buildSinglePassDeepDivePrompt(input: SinglePassDeepDivePromptInput): string {
  const hostA = input.hostAName || 'カイ';
  const hostB = input.hostBName || 'ミオ';
  const kw = input.keyword.trim();
  const currentDate = (input.recordedAtIso || new Date().toISOString()).slice(0, 10);
  const focus =
    (input.focusAngle || '').trim() ||
    '解決する本質的課題、内部アーキテクチャ・プロトコル挙動、最小実装コード差分、本番運用時の罠と選定判断基準';

  const seedSection =
    input.seedItems && input.seedItems.length > 0
      ? input.seedItems
          .map(
            (item, idx) =>
              `[Seed ${idx + 1}] ${item.title}\nURL: ${item.url}\n抜粋:\n${item.content.slice(0, 3200)}`
          )
          .join('\n\n')
      : '指定なし（公式ドキュメント・RFC・GitHubリポジトリ・信頼できる一次技術情報を優先して調査。複合トピックや実践スキル題材の場合は、基盤ツールの公式仕様と実践設計パターンを組み合わせて構成すること）';

  const prefilledMeta = JSON.stringify({
    episodeId: input.episodeId,
    keyword: kw,
    focusAngle: focus,
    title: `[Deep Dive] ${kw} — 設計思想と実践トレードオフ`,
    recordedAt: input.recordedAtIso,
    fps: 30,
    width: 1920,
    height: 1080,
    theme: 'dark_chassis',
  });

  return [
    'あなたはシニアエンジニア向け技術解説動画番組「agentCast Deep Dive」のテクニカルディレクター兼スクリプトライターです。',
    '以下の調査対象について一次技術情報を調査・整理し、1920x1080動画レンダラ用の SceneScript（schemaVersion: "1.0"）JSON を単一のJSONオブジェクトとして生成してください。',
    '',
    '【調査対象】',
    `- キーワード: ${kw}`,
    `- 深堀り観点: ${focus}`,
    `- 基準日: ${currentDate}`,
    '- 参照元シード:',
    seedSection,
    '',
    '【絶対遵守ルール（JSON単一出力）】',
    '1. 前置き・挨拶・謝罪・Markdown解説文は一切出力せず、必ず { から始まり } で終わる単一の有効なJSONオブジェクトのみを出力すること。"sceneScript" 等のラッパーキーで囲まないこと。',
    '2. 先にトップレベルの "dossier" オブジェクトに技術調査の結論（本質的課題・設計転換・運用上の罠・判断基準）を簡潔に確定させ、その事実に基づいて "sources", "chapters", "scenes", "beats" を一貫して構成すること。',
    '3. 存在しない架空URLは捏造せず、公式ドキュメントURL・GitHub URL・シードURLを使用すること。JSON文字列値の中に ```（三連バッククォート）や生の未エスケープ改行を含めないこと（コード内の改行は \\n で表現）。',
    `4. "kai"（${hostA} / ARCHITECT：設計・内部仕様・コード差分の論理解説）と "mio"（${hostB} / REVIEWER：本番運用・エッジケース・移行判断の鋭い質問）の2人掛け合いとし、「すごいですね！」等の無意味な相槌は禁止。`,
    '5. Dual-Mode（映像＋音声両立）規約：「これ」「ここ」等の指示代名詞単独は禁止し、「画面左のClientからTargetへの経路では…」「コード5行目のオプション指定では…」のように視覚要素と技術名を言語化すること。spokenText は 90〜220文字（生URLやバッククォート記号なし）、subtitleText は 36〜80文字の高密度要約字幕とすること。',
    `6. chapters は 4個（01: 本質的課題と設計思想 → 02: 内部構造と一次仕様・実行トレース → 03: コード/コマンド実装とBefore/After → 04: 運用の罠とトレードオフ判断）、beats は合計 12〜16 Beats で chapters の順番通りに構成すること。`,
    `7. scenes[] には arch_flow, source_spotlight, trace_log, code_morph, tradeoff_matrix の5種類すべてを最低1つずつ定義すること。code_morph の各 snapshots[].code は最大${MAX_CODE_LINES}行以内・1行${MAX_CODE_LINE_CHARS}文字以内を厳守し、tradeoff_matrix の各 rows[].cells の要素数は optionHeaders の列数（2〜4列）と完全一致させること。`,
    '',
    '【出力JSONスキーマ（全キー名・camelCase厳守）】',
    '{',
    '  "schemaVersion": "1.0",',
    `  "episodeMeta": ${prefilledMeta},`,
    '  "dossier": {',
    '    "coreProblem": "従来手法の限界と解決したい本質的課題（2〜3文）",',
    '    "designShift": "採用されたコアの設計思想・アーキテクチャ転換（1〜2文）",',
    '    "operationalGotchas": ["本番運用・実践時の落とし穴1", "落とし穴2"],',
    '    "decisionSummary": "どのような定量条件・運用要件で採用すべきかの結論"',
    '  },',
    '  "sources": [{ "refId": "src-1", "title": "...", "url": "https://...", "kind": "official_docs | rfc_spec | github_repo | github_pr_issue | benchmark_article", "accessedDate": "YYYY-MM-DD" }],',
    '  "chapters": [{ "chapterId": "ch-01", "indexLabel": "01", "title": "..." }],',
    '  "scenes": [',
    '    { "sceneId": "sc-arch", "type": "arch_flow", "title": "...", "direction": "LR", "zones": [{"zoneId":"z1","label":"..."}], "nodes": [{"nodeId":"n1","label":"...","sublabel":"...","kind":"client|service|worker|store|queue|external","zoneId":"z1"}], "edges": [{"edgeId":"e1","from":"n1","to":"n2","protocolLabel":"...","style":"solid|dashed"}] },',
    '    { "sceneId": "sc-spot", "type": "source_spotlight", "sourceRefId": "src-1", "sectionHeading": "...", "verbatimQuote": "...", "highlights": ["...", "..."], "regions": [{"regionId":"reg-1","label":"...","xPct":6,"yPct":28,"wPct":88,"hPct":54}] },',
    '    { "sceneId": "sc-trace", "type": "trace_log", "title": "...", "provenance": "ILLUSTRATIVE", "layout": "protocol_exchange", "actors": ["Caller", "Target"], "entries": [{"entryId":"tr-1","timestampLabel":"+0ms","direction":"req|res|err|info","headline":"...","payload":"..."}] },',
    '    { "sceneId": "sc-code", "type": "code_morph", "filePath": "...", "language": "bash", "runtimeTag": "...", "snapshots": [{"snapshotId":"snap-1","tabLabel":"Before","code":"..."},{"snapshotId":"snap-2","tabLabel":"After","code":"..."}] },',
    '    { "sceneId": "sc-mat", "type": "tradeoff_matrix", "title": "...", "optionHeaders": ["従来手法", "提案手法", "代替案"], "rows": [{"rowId":"r-1","criterion":"...","cells":[{"text":"...","emphasis":"caution"},{"text":"...","emphasis":"advantage"},{"text":"...","emphasis":"neutral"}]}], "decisionRule": "..." }',
    '  ],',
    '  "beats": [',
    '    { "beatId": "beat-01", "chapterId": "ch-01", "speaker": "mio", "spokenText": "...", "subtitleText": "...", "sceneId": "sc-arch", "visual": { "sceneType": "arch_flow", "activeNodeIds": ["n1"], "activeEdgeIds": ["e1"], "packetFlow": true, "dimInactive": true, "callout": { "targetNodeId": "n1", "text": "..." } } },',
    '    { "beatId": "beat-02", "chapterId": "ch-02", "speaker": "kai", "spokenText": "...", "subtitleText": "...", "sceneId": "sc-spot", "visual": { "sceneType": "source_spotlight", "activeRegionId": "reg-1", "annotationText": "..." } },',
    '    { "beatId": "beat-03", "chapterId": "ch-02", "speaker": "mio", "spokenText": "...", "subtitleText": "...", "sceneId": "sc-trace", "visual": { "sceneType": "trace_log", "visibleEntryIds": ["tr-1"], "activeEntryId": "tr-1", "highlightTokens": ["..."] } },',
    '    { "beatId": "beat-04", "chapterId": "ch-03", "speaker": "kai", "spokenText": "...", "subtitleText": "...", "sceneId": "sc-code", "visual": { "sceneType": "code_morph", "snapshotId": "snap-1", "focusLineRanges": [[1, 4]], "inspectorNote": { "heading": "...", "points": ["..."] } } },',
    '    { "beatId": "beat-05", "chapterId": "ch-04", "speaker": "mio", "spokenText": "...", "subtitleText": "...", "sceneId": "sc-mat", "visual": { "sceneType": "tradeoff_matrix", "visibleRowIds": ["r-1"], "activeRowId": "r-1", "activeOptionIndex": 1, "showDecisionRule": true } }',
    '  ]',
    '}',
  ].join('\n');
}

export function buildDossierMarkdownFromScript(
  script: SceneScript,
  rawParsedObj?: Record<string, unknown>
): string {
  const dossierObj =
    rawParsedObj &&
    typeof rawParsedObj.dossier === 'object' &&
    rawParsedObj.dossier !== null &&
    !Array.isArray(rawParsedObj.dossier)
      ? (rawParsedObj.dossier as Record<string, unknown>)
      : undefined;

  if (typeof rawParsedObj?.dossierMarkdown === 'string' && rawParsedObj.dossierMarkdown.trim().length >= 160) {
    return rawParsedObj.dossierMarkdown.trim();
  }

  const lines: string[] = [
    `# Technical Dossier: ${script.episodeMeta.keyword}`,
    '',
    `- **タイトル**: ${script.episodeMeta.title}`,
    `- **深堀り観点**: ${script.episodeMeta.focusAngle}`,
    `- **記録日時**: ${script.episodeMeta.recordedAt.slice(0, 10)}`,
    '',
    '## 1. 解決する本質的課題と設計思想（Why & Design Shift）',
  ];

  const coreProblem = typeof dossierObj?.coreProblem === 'string' ? dossierObj.coreProblem.trim() : '';
  const designShift = typeof dossierObj?.designShift === 'string' ? dossierObj.designShift.trim() : '';
  if (coreProblem) lines.push(`- **従来手法の課題**: ${coreProblem}`);
  if (designShift) lines.push(`- **コアの設計転換**: ${designShift}`);
  if (!coreProblem && !designShift) {
    script.beats.slice(0, 2).forEach((b) => {
      lines.push(`- **${b.speaker.toUpperCase()}**: ${b.spokenText}`);
    });
  }

  lines.push('', '## 2. 論理アーキテクチャと実行・通信トレース（ArchFlow & Trace）');
  for (const sc of script.scenes) {
    if (sc.type === 'arch_flow') {
      lines.push(`### ${sc.title}`);
      for (const n of sc.nodes) {
        lines.push(`- **Node [${n.nodeId}] ${n.label}** (${n.kind})${n.sublabel ? ` — ${n.sublabel}` : ''}`);
      }
      for (const e of sc.edges) {
        lines.push(`- **Flow**: \`${e.from}\` → \`${e.to}\`${e.protocolLabel ? ` (${e.protocolLabel})` : ''}`);
      }
    } else if (sc.type === 'trace_log') {
      lines.push(`### ${sc.title} [${sc.provenance}]`);
      for (const entry of sc.entries) {
        lines.push(
          `- \`${entry.timestampLabel}\` **${(entry.direction || 'info').toUpperCase()}** ${entry.headline}${entry.payload ? ` — \`${entry.payload}\`` : ''}`
        );
      }
    }
  }

  lines.push('', '## 3. 一次ソース証跡リスト（Primary Sources）');
  for (const src of script.sources) {
    lines.push(`- **[${src.refId}] ${src.title}** (\`${src.kind}\`, ${src.accessedDate})`);
    lines.push(`  - URL: ${src.url}`);
  }
  for (const sc of script.scenes) {
    if (sc.type === 'source_spotlight') {
      lines.push(`  - **${sc.sectionHeading}**: "${sc.verbatimQuote}"`);
      if (sc.highlights?.length) {
        sc.highlights.forEach((h) => lines.push(`    - ${h}`));
      }
    }
  }

  lines.push('', '## 4. 実装コード・コマンド比較スナップショット（CodeMorph）');
  for (const sc of script.scenes) {
    if (sc.type === 'code_morph') {
      lines.push(`### \`${sc.filePath}\` (${sc.language}${sc.runtimeTag ? ` / ${sc.runtimeTag}` : ''})`);
      for (const snap of sc.snapshots) {
        lines.push(`#### [${snap.snapshotId}] ${snap.tabLabel}`, '```' + sc.language, snap.code, '```');
      }
    }
  }

  lines.push('', '## 5. トレードオフ比較と運用・実践の勘所（TradeoffMatrix & Gotchas）');
  for (const sc of script.scenes) {
    if (sc.type === 'tradeoff_matrix') {
      lines.push(`### ${sc.title}`);
      lines.push(`- **比較軸**: 評価項目 | ${sc.optionHeaders.join(' | ')}`);
      for (const r of sc.rows) {
        lines.push(`  - **${r.criterion}**: ${r.cells.map((c) => `${c.text} (${c.emphasis})`).join(' / ')}`);
      }
      lines.push(`- **Decision Rule**: ${sc.decisionRule}`);
    }
  }
  if (Array.isArray(dossierObj?.operationalGotchas)) {
    dossierObj!.operationalGotchas.forEach((g) => {
      if (typeof g === 'string' && g.trim()) lines.push(`- **Gotcha**: ${g.trim()}`);
    });
  }
  if (typeof dossierObj?.decisionSummary === 'string' && dossierObj.decisionSummary.trim()) {
    lines.push(`- **結論**: ${dossierObj.decisionSummary.trim()}`);
  }

  return lines.join('\n');
}
