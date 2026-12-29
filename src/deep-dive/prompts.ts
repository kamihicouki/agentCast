import { repairJsonObjectText } from '../providers/json-repair';
import type { FeedItem } from '../shared/types';
import {
  MAX_CODE_LINE_CHARS,
  MAX_CODE_LINES,
  validateSceneScript,
  type SceneScript,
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

  return [
    'あなたはエンジニア向け技術解説番組「agentCast Deep Dive」のテクニカルディレクター兼スクリプトライターです。',
    '以下の「Technical Dossier」を事実根拠として、1920x1080動画レンダラ用の SceneScript（schemaVersion: "1.0"）JSONを生成してください。',
    '',
    '【入力 Technical Dossier】',
    input.dossierMarkdown.trim(),
    '',
    '【エピソードメタ情報】',
    `- episodeId: "${input.episodeId}"`,
    `- keyword: "${input.keyword.trim()}"`,
    `- focusAngle: "${(input.focusAngle || '内部構造・コード実装・運用トレードオフの深堀り').trim()}"`,
    `- recordedAt: "${input.recordedAtIso}"`,
    '- theme: "dark_chassis"',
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
    '1. chapters は 4〜5個（01: 従来の課題 → 02: 内部メカニズムと一次仕様 → 03: コード実装とBefore/After変形 → 04: 運用上の罠とトレードオフ判断）、beats は合計 12〜20 Beats で構成すること。',
    '2. scenes[] には arch_flow, source_spotlight, trace_log, code_morph, tradeoff_matrix の5種類すべてを最低1つずつ定義し、beats[] からは sceneId と visual の状態のみを参照すること。',
    `3. code_morph の各 snapshots[].code は必ず ${MAX_CODE_LINES}行以内・1行${MAX_CODE_LINE_CHARS}文字以内に収め、focusLineRanges は [[開始行, 終了行]]（1始まり）で指定すること。`,
    '4. source_spotlight には sourceRefId（sources[].refId と一致）, sectionHeading, verbatimQuote, highlights（2〜3行の要点配列）, regions（xPct/yPct/wPct/hPct）を含めること。',
    '5. tradeoff_matrix の各 rows[].cells の要素数は optionHeaders の要素数（2〜4列）と完全一致させ、visibleRowIds で段階的に行を開示し、最終Beatで showDecisionRule: true にすること。',
    '6. trace_log の provenance は "CAPTURED" または "ILLUSTRATIVE" とし、layout は "protocol_exchange" または "terminal_stream" とすること。',
    '',
    '【JSONスキーマ構造（全キー名を厳守）】',
    '{',
    '  "schemaVersion": "1.0",',
    '  "episodeMeta": { "episodeId": "...", "keyword": "...", "focusAngle": "...", "title": "[Deep Dive] ...", "recordedAt": "...", "fps": 30, "width": 1920, "height": 1080, "theme": "dark_chassis" },',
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

export function buildStage2RepairPrompt(previousJsonText: string, issues: string[]): string {
  return [
    '直前に出力された SceneScript JSON に以下のスキーマ検証エラーが検出されました。',
    '',
    '【検出されたエラー一覧】',
    ...issues.map((iss, idx) => `${idx + 1}. ${iss}`),
    '',
    '【修正対象のJSON】',
    previousJsonText.slice(0, 28000),
    '',
    '【修正ルール】',
    `1. 指摘されたエラー箇所（コードの${MAX_CODE_LINES}行・${MAX_CODE_LINE_CHARS}文字超過の短縮、存在しないID参照の修正、比較テーブル列数の不一致など）のみを正確に修正し、他の技術内容は維持してください。`,
    `2. 修正済みの完全な SceneScript JSON のみを出力し、最終行に ${SCENESCRIPT_SENTINEL} とだけ出力してください。`,
  ].join('\n');
}

export function extractStage1Dossier(rawText: string): string {
  const cleaned = (rawText || '').trim();
  if (!cleaned) {
    throw new Error('Stage 1 技術調査 Dossier の応答が空でした。');
  }
  const idx = cleaned.indexOf(DOSSIER_SENTINEL);
  const body = (idx >= 0 ? cleaned.slice(0, idx) : cleaned).trim();
  if (body.length < 120) {
    throw new Error('Stage 1 技術調査 Dossier の内容が短すぎます。');
  }
  return body;
}

export function extractRawJsonCandidate(rawText: string): string {
  const withoutSentinel = (rawText || '').replace(SCENESCRIPT_SENTINEL, '').trim();
  const fenceMatch = withoutSentinel.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch?.[1]) {
    return fenceMatch[1].trim();
  }
  const firstBrace = withoutSentinel.indexOf('{');
  const lastBrace = withoutSentinel.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    return withoutSentinel.slice(firstBrace, lastBrace + 1);
  }
  return withoutSentinel;
}

export function parseAndValidateSceneScriptResponse(
  rawText: string
): { ok: true; script: SceneScript } | { ok: false; rawJsonText: string; issues: string[] } {
  const candidate = extractRawJsonCandidate(rawText);
  if (!candidate || !candidate.includes('{')) {
    return {
      ok: false,
      rawJsonText: rawText || '',
      issues: ['応答から JSON オブジェクトを抽出できませんでした。'],
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    try {
      const repaired = repairJsonObjectText(candidate);
      parsed = JSON.parse(repaired);
    } catch (err) {
      return {
        ok: false,
        rawJsonText: candidate,
        issues: [`JSON構文エラー: ${err instanceof Error ? err.message : String(err)}`],
      };
    }
  }

  const validated = validateSceneScript(parsed);
  if (!validated.ok) {
    return {
      ok: false,
      rawJsonText: candidate,
      issues: validated.issues,
    };
  }

  return { ok: true, script: validated.data };
}
