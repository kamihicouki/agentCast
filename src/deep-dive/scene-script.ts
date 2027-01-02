import type {
  ChapterSourceRef,
  DialogueTurn,
  EpisodeChapter,
  ExtensionSettings,
  SourceId,
} from '../shared/types';
import { detectSourceFromUrl } from '../shared/url-utils';

export type DeepDiveSpeaker = 'kai' | 'mio';
export type DeepDiveThemeMode = 'dark_chassis' | 'paper_light';
export type ScenePrimitiveType =
  | 'arch_flow'
  | 'code_morph'
  | 'source_spotlight'
  | 'tradeoff_matrix'
  | 'trace_log';

export interface DeepDiveChapter {
  chapterId: string;
  indexLabel: string; // "01", "02", ...
  title: string;
}

export type SourceRefKind =
  | 'official_docs'
  | 'rfc_spec'
  | 'github_repo'
  | 'github_pr_issue'
  | 'benchmark_article';

export interface DeepDiveSourceRef {
  refId: string;
  title: string;
  url: string;
  kind: SourceRefKind;
  accessedDate: string;
}

// 1. ArchFlow
export interface ArchFlowZone {
  zoneId: string;
  label: string;
}

export interface ArchFlowNode {
  nodeId: string;
  label: string;
  sublabel?: string;
  kind: 'client' | 'service' | 'worker' | 'store' | 'queue' | 'external';
  zoneId?: string;
}

export interface ArchFlowEdge {
  edgeId: string;
  from: string;
  to: string;
  protocolLabel?: string;
  style?: 'solid' | 'dashed';
}

export interface ArchFlowScene {
  sceneId: string;
  type: 'arch_flow';
  title: string;
  direction?: 'LR' | 'TB';
  zones?: ArchFlowZone[];
  nodes: ArchFlowNode[];
  edges: ArchFlowEdge[];
}

// 2. CodeMorph
export interface CodeSnapshot {
  snapshotId: string;
  tabLabel: string;
  code: string;
}

export type SupportedCodeLanguage =
  | 'typescript'
  | 'javascript'
  | 'python'
  | 'go'
  | 'rust'
  | 'bash'
  | 'json'
  | 'yaml'
  | 'sql'
  | 'http';

export interface CodeMorphScene {
  sceneId: string;
  type: 'code_morph';
  filePath: string;
  language: SupportedCodeLanguage;
  runtimeTag?: string;
  snapshots: CodeSnapshot[];
}

// 3. SourceSpotlight
export interface SpotlightRegion {
  regionId: string;
  label?: string;
  xPct: number;
  yPct: number;
  wPct: number;
  hPct: number;
}

export interface SourceSpotlightScene {
  sceneId: string;
  type: 'source_spotlight';
  sourceRefId: string;
  sectionHeading: string;
  imageAssetPath?: string;
  verbatimQuote: string;
  highlights?: string[];
  regions?: SpotlightRegion[];
}

// 4. TradeoffMatrix
export interface TradeoffCell {
  text: string;
  emphasis?: 'advantage' | 'caution' | 'neutral';
}

export interface TradeoffRow {
  rowId: string;
  criterion: string;
  cells: TradeoffCell[];
}

export interface TradeoffMatrixScene {
  sceneId: string;
  type: 'tradeoff_matrix';
  title: string;
  optionHeaders: string[];
  rows: TradeoffRow[];
  decisionRule: string;
}

// 5. TraceLog
export interface TraceLogEntry {
  entryId: string;
  timestampLabel?: string;
  direction?: 'req' | 'res' | 'err' | 'info';
  headline: string;
  payload?: string;
}

export interface TraceLogScene {
  sceneId: string;
  type: 'trace_log';
  title: string;
  provenance: 'CAPTURED' | 'ILLUSTRATIVE';
  layout: 'terminal_stream' | 'protocol_exchange';
  actors?: [string, string];
  entries: TraceLogEntry[];
}

export type SceneDefinition =
  | ArchFlowScene
  | CodeMorphScene
  | SourceSpotlightScene
  | TradeoffMatrixScene
  | TraceLogScene;

export type BeatVisualState =
  | {
      sceneType: 'arch_flow';
      activeNodeIds?: string[];
      activeEdgeIds?: string[];
      packetFlow?: boolean;
      dimInactive?: boolean;
      callout?: { targetNodeId: string; text: string };
    }
  | {
      sceneType: 'code_morph';
      snapshotId: string;
      focusLineRanges?: [number, number][];
      inspectorNote?: {
        heading: string;
        points: string[];
      };
    }
  | {
      sceneType: 'source_spotlight';
      activeRegionId?: string | null;
      annotationText?: string;
    }
  | {
      sceneType: 'tradeoff_matrix';
      visibleRowIds: string[];
      activeRowId?: string;
      activeOptionIndex?: number;
      showDecisionRule?: boolean;
    }
  | {
      sceneType: 'trace_log';
      visibleEntryIds: string[];
      activeEntryId: string;
      highlightTokens?: string[];
    };

export interface BeatTiming {
  speechDurationMs: number;
  pauseAfterMs: number;
  startFrame: number;
  durationInFrames: number;
  endFrame: number;
}

export interface DeepDiveBeat {
  beatId: string;
  chapterId: string;
  speaker: DeepDiveSpeaker;
  spokenText: string;
  subtitleText: string;
  sceneId: string;
  visual: BeatVisualState;
  timing?: BeatTiming;
}

export interface SceneScript {
  schemaVersion: '1.0';
  episodeMeta: {
    episodeId: string;
    keyword: string;
    focusAngle: string;
    title: string;
    recordedAt: string;
    fps: 30;
    width: 1920;
    height: 1080;
    theme: DeepDiveThemeMode;
  };
  sources: DeepDiveSourceRef[];
  chapters: DeepDiveChapter[];
  scenes: SceneDefinition[];
  beats: DeepDiveBeat[];
}

export interface HydratedDeepDiveBundle {
  script: SceneScript;
  totalFrames: number;
  totalDurationSec: number;
  youtubeDescription: string;
}

export const MAX_CODE_LINES = 22;
export const MAX_CODE_LINE_CHARS = 76;

function isNonEmptyString(val: unknown): val is string {
  return typeof val === 'string' && val.trim().length > 0;
}

/**
 * Pure TypeScript strict schema & cross-reference validator matching SceneScript v1.0.
 */
export interface SceneScriptFallbackMeta {
  episodeId?: string;
  keyword?: string;
  focusAngle?: string;
  title?: string;
  recordedAt?: string;
  theme?: DeepDiveThemeMode;
  fallbackUrls?: Array<{ title?: string; url: string }>;
}

const WRAPPER_KEYS = [
  'sceneScript',
  'scene_script',
  'scenescript',
  'script',
  'episode',
  'data',
  'result',
  'output',
  'response',
] as const;

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val));
}

function unwrapSceneScriptRoot(raw: unknown): Record<string, unknown> | null {
  if (!isPlainRecord(raw)) return null;
  let obj: Record<string, unknown> = { ...raw };
  for (let depth = 0; depth < 3; depth++) {
    const hasCoreArrays = Array.isArray(obj.scenes) && Array.isArray(obj.beats);
    if (hasCoreArrays) break;
    let unwrapped = false;
    for (const key of WRAPPER_KEYS) {
      const child = obj[key];
      if (
        isPlainRecord(child) &&
        (Array.isArray(child.scenes) ||
          Array.isArray(child.beats) ||
          Array.isArray(child.chapters) ||
          isPlainRecord(child.episodeMeta) ||
          isPlainRecord(child.episode_meta))
      ) {
        const rest = { ...obj };
        delete rest[key];
        obj = { ...rest, ...child };
        unwrapped = true;
        break;
      }
    }
    if (!unwrapped) break;
  }
  return obj;
}

function pickStr(...vals: unknown[]): string {
  for (const v of vals) {
    if (typeof v === 'string' && v.trim().length > 0) return v.trim();
  }
  return '';
}

function cleanHttpUrl(rawUrl: unknown): string {
  if (typeof rawUrl !== 'string') return '';
  let u = rawUrl.trim();
  const mdLink = /\[[^\]]*\]\((https?:\/\/[^)\s]+)\)/i.exec(u);
  if (mdLink?.[1]) u = mdLink[1].trim();
  u = u.replace(/^<+|>+$/g, '').trim();
  return /^https?:\/\//i.test(u) ? u : '';
}

function normalizeSceneType(rawType: unknown): ScenePrimitiveType | null {
  if (typeof rawType !== 'string') return null;
  const norm = rawType
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
  if (norm === 'arch_flow' || norm === 'archflow' || norm === 'architecture_flow') return 'arch_flow';
  if (norm === 'code_morph' || norm === 'codemorph' || norm === 'code_diff') return 'code_morph';
  if (norm === 'source_spotlight' || norm === 'sourcespotlight' || norm === 'spotlight') {
    return 'source_spotlight';
  }
  if (norm === 'tradeoff_matrix' || norm === 'tradeoffmatrix' || norm === 'matrix') {
    return 'tradeoff_matrix';
  }
  if (norm === 'trace_log' || norm === 'tracelog' || norm === 'wire_trace') return 'trace_log';
  return null;
}

function normalizeCodeBlock(code: string): string {
  const expanded = code.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\t/g, '  ');
  let lines = expanded.split('\n');
  if (lines.length > MAX_CODE_LINES) {
    // Drop leading/trailing blank lines and collapse consecutive blank lines first
    while (lines.length > MAX_CODE_LINES && lines[0]?.trim() === '') lines.shift();
    while (lines.length > MAX_CODE_LINES && lines[lines.length - 1]?.trim() === '') lines.pop();
    if (lines.length > MAX_CODE_LINES) {
      const collapsed: string[] = [];
      for (const ln of lines) {
        if (ln.trim() === '' && collapsed[collapsed.length - 1]?.trim() === '') continue;
        collapsed.push(ln);
      }
      lines = collapsed;
    }
    if (lines.length > MAX_CODE_LINES) {
      lines = lines.slice(0, MAX_CODE_LINES);
    }
  }
  return lines
    .map((ln) => (ln.length > MAX_CODE_LINE_CHARS ? `${ln.slice(0, MAX_CODE_LINE_CHARS - 1)}…` : ln))
    .join('\n');
}

/**
 * Deterministic LLM response normalizer & auto-healer for Stage 2 / Stage 2.5 SceneScript JSON.
 * Unwraps common wrapper objects, synthesizes missing/flat/snake_case episodeMeta from fallbackMeta,
 * repairs overlong code lines/snapshots, resolves cross-reference mismatches, and orders beats by chapter
 * before strict `validateSceneScript` runs.
 */
export function normalizeLlmSceneScriptPayload(
  raw: unknown,
  options?: {
    fallbackMeta?: SceneScriptFallbackMeta;
    previousPartial?: Record<string, unknown>;
  }
): unknown {
  const unwrapped = unwrapSceneScriptRoot(raw);
  if (!unwrapped) return raw;

  const prev = options?.previousPartial ? unwrapSceneScriptRoot(options.previousPartial) : null;
  const doc: Record<string, unknown> = prev ? { ...prev, ...unwrapped } : { ...unwrapped };
  const fb = options?.fallbackMeta;

  // 1. Synthesize episodeMeta deterministically from any nested, snake_case, flat, or fallback fields
  const rawMetaCandidates = [
    doc.episodeMeta,
    doc.episode_meta,
    doc.metadata,
    doc.meta,
    isPlainRecord(doc.episode) ? doc.episode : null,
    prev?.episodeMeta,
    prev?.episode_meta,
  ].filter(isPlainRecord);
  const mergedMeta: Record<string, unknown> = Object.assign({}, ...rawMetaCandidates.reverse());

  const unwrapScenesCollection = (val: unknown): unknown[] => {
    if (Array.isArray(val)) return val;
    if (isPlainRecord(val)) {
      return Object.entries(val)
        .filter(([, v]) => isPlainRecord(v))
        .map(([k, v]) => {
          const rec = v as Record<string, unknown>;
          const guessedType = normalizeSceneType(rec.type ?? rec.sceneType ?? rec.scene_type ?? k);
          return {
            ...rec,
            sceneId: pickStr(rec.sceneId, rec.scene_id, rec.id, k),
            ...(guessedType ? { type: guessedType } : {}),
          };
        });
    }
    return [];
  };
  const primaryScenesArr = unwrapScenesCollection(doc.scenes);
  const rawScenesArr =
    primaryScenesArr.length > 0 ? primaryScenesArr : unwrapScenesCollection(prev?.scenes);
  const rawChaptersArr = Array.isArray(doc.chapters)
    ? doc.chapters
    : Array.isArray(prev?.chapters)
      ? (prev!.chapters as unknown[])
      : [];
  const firstSceneTitle = isPlainRecord(rawScenesArr[0]) ? pickStr(rawScenesArr[0].title) : '';
  const firstChapterTitle = isPlainRecord(rawChaptersArr[0]) ? pickStr(rawChaptersArr[0].title) : '';

  const keyword = pickStr(
    mergedMeta.keyword,
    doc.keyword,
    doc.topic,
    fb?.keyword,
    firstSceneTitle,
    firstChapterTitle,
    'Technical Deep Dive'
  );
  const titleBase = pickStr(
    mergedMeta.title,
    mergedMeta.episodeTitle,
    mergedMeta.episode_title,
    doc.title,
    doc.episodeTitle,
    fb?.title,
    keyword
  );
  const focusAngle = pickStr(
    mergedMeta.focusAngle,
    mergedMeta.focus_angle,
    doc.focusAngle,
    doc.focus_angle,
    fb?.focusAngle,
    '内部構造・コード実装・運用トレードオフの深堀り'
  );
  const episodeId = pickStr(
    mergedMeta.episodeId,
    mergedMeta.episode_id,
    doc.episodeId,
    doc.episode_id,
    fb?.episodeId,
    `dd-${Date.now()}`
  );
  const recordedAt = pickStr(
    mergedMeta.recordedAt,
    mergedMeta.recorded_at,
    doc.recordedAt,
    doc.recorded_at,
    fb?.recordedAt,
    new Date().toISOString()
  );
  const rawTheme = pickStr(mergedMeta.theme, doc.theme, fb?.theme);
  const theme: DeepDiveThemeMode = rawTheme === 'paper_light' ? 'paper_light' : 'dark_chassis';

  const episodeMeta = {
    episodeId,
    keyword,
    focusAngle,
    title: titleBase.startsWith('[Deep Dive]') ? titleBase : `[Deep Dive] ${titleBase}`,
    recordedAt,
    fps: 30 as const,
    width: 1920 as const,
    height: 1080 as const,
    theme,
  };

  // 2. Normalize sources[]
  const rawSourcesInput = Array.isArray(doc.sources)
    ? doc.sources
    : Array.isArray(doc.references)
      ? doc.references
      : Array.isArray(doc.primarySources)
        ? doc.primarySources
        : Array.isArray(doc.primary_sources)
          ? doc.primary_sources
          : Array.isArray(prev?.sources)
            ? (prev!.sources as unknown[])
            : [];

  const validKinds = new Set([
    'official_docs',
    'rfc_spec',
    'github_repo',
    'github_pr_issue',
    'benchmark_article',
  ]);
  const usedRefIds = new Set<string>();
  const normalizedSources: DeepDiveSourceRef[] = [];
  const fallbackUrlPool = (fb?.fallbackUrls || []).filter((item) => Boolean(cleanHttpUrl(item.url)));

  rawSourcesInput.forEach((sRaw, idx) => {
    if (!isPlainRecord(sRaw)) return;
    let baseRef = pickStr(sRaw.refId, sRaw.ref_id, sRaw.id, sRaw.sourceId, `src-${idx + 1}`);
    if (usedRefIds.has(baseRef)) {
      let suffix = 2;
      while (usedRefIds.has(`${baseRef}-${suffix}`)) suffix++;
      baseRef = `${baseRef}-${suffix}`;
    }
    usedRefIds.add(baseRef);

    const fallbackEntry = fallbackUrlPool[idx] || fallbackUrlPool[0];
    const url =
      cleanHttpUrl(sRaw.url || sRaw.href || sRaw.link) ||
      (fallbackEntry ? cleanHttpUrl(fallbackEntry.url) : '') ||
      `https://www.google.com/search?q=${encodeURIComponent(keyword)}`;
    const srcTitle = pickStr(sRaw.title, sRaw.name, sRaw.label, fallbackEntry?.title, `${keyword} Primary Reference ${idx + 1}`);
    const rawKind = pickStr(sRaw.kind, sRaw.type).toLowerCase();
    const kind = (validKinds.has(rawKind) ? rawKind : 'official_docs') as SourceRefKind;
    const accessedDate = pickStr(
      sRaw.accessedDate,
      sRaw.accessed_date,
      recordedAt.slice(0, 10)
    );
    normalizedSources.push({
      refId: baseRef,
      title: srcTitle,
      url,
      kind,
      accessedDate,
    });
  });

  if (normalizedSources.length === 0) {
    if (fallbackUrlPool.length > 0) {
      fallbackUrlPool.slice(0, 3).forEach((entry, idx) => {
        normalizedSources.push({
          refId: `src-${idx + 1}`,
          title: pickStr(entry.title, `${keyword} Primary Source ${idx + 1}`),
          url: cleanHttpUrl(entry.url),
          kind: 'official_docs',
          accessedDate: recordedAt.slice(0, 10),
        });
      });
    } else {
      normalizedSources.push({
        refId: 'src-1',
        title: `${keyword} Technical Documentation`,
        url: `https://www.google.com/search?q=${encodeURIComponent(keyword)}`,
        kind: 'official_docs',
        accessedDate: recordedAt.slice(0, 10),
      });
    }
  }
  const validSourceIds = new Set(normalizedSources.map((s) => s.refId));
  const defaultSourceRefId = normalizedSources[0].refId;

  // 3. Normalize scenes[]
  const usedSceneIds = new Set<string>();
  const normalizedScenes: Record<string, unknown>[] = [];
  const supportedLangs = new Set([
    'typescript',
    'javascript',
    'python',
    'go',
    'rust',
    'bash',
    'json',
    'yaml',
    'sql',
    'http',
  ]);
  const validNodeKinds = new Set(['client', 'service', 'worker', 'store', 'queue', 'external']);

  rawScenesArr.forEach((scRaw, idx) => {
    if (!isPlainRecord(scRaw)) return;
    const type = normalizeSceneType(scRaw.type ?? scRaw.sceneType ?? scRaw.scene_type ?? scRaw.kind);
    if (!type) return;

    let sceneId = pickStr(scRaw.sceneId, scRaw.scene_id, scRaw.id, `sc-${type}-${idx + 1}`);
    if (usedSceneIds.has(sceneId)) {
      let suffix = 2;
      while (usedSceneIds.has(`${sceneId}-${suffix}`)) suffix++;
      sceneId = `${sceneId}-${suffix}`;
    }
    usedSceneIds.add(sceneId);

    if (type === 'arch_flow') {
      const title = pickStr(scRaw.title, scRaw.heading, scRaw.label, `${keyword} アーキテクチャ構成`);
      const rawZones = Array.isArray(scRaw.zones) ? scRaw.zones.filter(isPlainRecord) : [];
      const zones = rawZones
        .map((z, zi) => ({
          zoneId: pickStr(z.zoneId, z.zone_id, z.id, `z-${zi + 1}`),
          label: pickStr(z.label, z.title, z.name, `zone ${zi + 1}`),
        }))
        .slice(0, 4);

      const rawNodes = Array.isArray(scRaw.nodes) ? scRaw.nodes.filter(isPlainRecord) : [];
      const usedNodeIds = new Set<string>();
      const nodes = rawNodes.slice(0, 8).map((n, ni) => {
        let nodeId = pickStr(n.nodeId, n.node_id, n.id, `n-${ni + 1}`);
        if (usedNodeIds.has(nodeId)) nodeId = `${nodeId}-${ni + 1}`;
        usedNodeIds.add(nodeId);
        const rawKind = pickStr(n.kind, n.type, 'service').toLowerCase();
        return {
          nodeId,
          label: pickStr(n.label, n.name, n.title, nodeId),
          ...(pickStr(n.sublabel, n.sub_label, n.subtitle, n.role)
            ? { sublabel: pickStr(n.sublabel, n.sub_label, n.subtitle, n.role) }
            : {}),
          kind: validNodeKinds.has(rawKind) ? rawKind : 'service',
          ...(pickStr(n.zoneId, n.zone_id, n.zone) ? { zoneId: pickStr(n.zoneId, n.zone_id, n.zone) } : {}),
        };
      });
      if (nodes.length === 1) {
        const extraId = usedNodeIds.has('n-target') ? 'n-target-2' : 'n-target';
        usedNodeIds.add(extraId);
        nodes.push({
          nodeId: extraId,
          label: `${keyword} Core`,
          kind: 'service',
        });
      }
      if (nodes.length < 2) return;

      const rawEdges = Array.isArray(scRaw.edges) ? scRaw.edges.filter(isPlainRecord) : [];
      const edges = rawEdges
        .map((e, ei) => ({
          edgeId: pickStr(e.edgeId, e.edge_id, e.id, `e-${ei + 1}`),
          from: pickStr(e.from, e.source, e.fromNodeId),
          to: pickStr(e.to, e.target, e.toNodeId),
          ...(pickStr(e.protocolLabel, e.protocol_label, e.label)
            ? { protocolLabel: pickStr(e.protocolLabel, e.protocol_label, e.label) }
            : {}),
          style: e.style === 'dashed' ? 'dashed' : 'solid',
        }))
        .filter((e) => usedNodeIds.has(e.from) && usedNodeIds.has(e.to));

      normalizedScenes.push({
        sceneId,
        type,
        title,
        direction: scRaw.direction === 'TB' ? 'TB' : 'LR',
        ...(zones.length > 0 ? { zones } : {}),
        nodes,
        edges,
      });
    } else if (type === 'code_morph') {
      const filePath = pickStr(scRaw.filePath, scRaw.file_path, scRaw.path, scRaw.filename, scRaw.title, 'src/index.ts');
      const rawLang = pickStr(scRaw.language, scRaw.lang, 'typescript').toLowerCase();
      const language = supportedLangs.has(rawLang)
        ? rawLang
        : rawLang === 'ts' || rawLang === 'tsx'
          ? 'typescript'
          : rawLang === 'js' || rawLang === 'jsx'
            ? 'javascript'
            : rawLang === 'py'
              ? 'python'
              : rawLang === 'sh' || rawLang === 'shell' || rawLang === 'zsh' || rawLang === 'cli' || rawLang === 'text' || rawLang === 'markdown' || rawLang === 'md'
                ? 'bash'
                : rawLang === 'c' || rawLang === 'cpp' || rawLang === 'c++' || rawLang === 'zig'
                  ? 'rust'
                  : 'typescript';

      let rawSnaps = Array.isArray(scRaw.snapshots)
        ? scRaw.snapshots.filter(isPlainRecord)
        : Array.isArray(scRaw.versions)
          ? (scRaw.versions as unknown[]).filter(isPlainRecord)
          : [];
      if (rawSnaps.length === 0 && typeof scRaw.code === 'string') {
        rawSnaps = [{ snapshotId: 'snap-1', tabLabel: 'Implementation', code: scRaw.code }];
      }
      if (
        rawSnaps.length === 0 &&
        (typeof scRaw.beforeCode === 'string' || typeof scRaw.afterCode === 'string')
      ) {
        if (typeof scRaw.beforeCode === 'string') {
          rawSnaps.push({ snapshotId: 'snap-before', tabLabel: 'Before', code: scRaw.beforeCode });
        }
        if (typeof scRaw.afterCode === 'string') {
          rawSnaps.push({ snapshotId: 'snap-after', tabLabel: 'After', code: scRaw.afterCode });
        }
      }

      const snapshots = rawSnaps
        .map((sn, si) => {
          const codeVal =
            typeof sn.code === 'string'
              ? sn.code
              : Array.isArray(sn.lines)
                ? sn.lines.map(String).join('\n')
                : '';
          if (!codeVal.trim()) return null;
          const snapshotId = pickStr(sn.snapshotId, sn.snapshot_id, sn.id, `snap-${si + 1}`);
          const tabLabel = pickStr(sn.tabLabel, sn.tab_label, sn.label, sn.title, snapshotId);
          return {
            snapshotId,
            tabLabel,
            code: normalizeCodeBlock(codeVal),
          };
        })
        .filter(Boolean);

      if (snapshots.length === 0) return;
      normalizedScenes.push({
        sceneId,
        type,
        filePath,
        language,
        ...(pickStr(scRaw.runtimeTag, scRaw.runtime_tag)
          ? { runtimeTag: pickStr(scRaw.runtimeTag, scRaw.runtime_tag) }
          : {}),
        snapshots,
      });
    } else if (type === 'source_spotlight') {
      const candidateRef = pickStr(scRaw.sourceRefId, scRaw.source_ref_id, scRaw.refId, scRaw.sourceId);
      const sourceRefId = validSourceIds.has(candidateRef) ? candidateRef : defaultSourceRefId;
      const matchedSrc = normalizedSources.find((s) => s.refId === sourceRefId) || normalizedSources[0];
      const highlights = Array.isArray(scRaw.highlights)
        ? scRaw.highlights.map((h) => String(h || '').trim()).filter(Boolean)
        : [];
      const sectionHeading = pickStr(
        scRaw.sectionHeading,
        scRaw.section_heading,
        scRaw.heading,
        scRaw.title,
        matchedSrc.title
      );
      const verbatimQuote = pickStr(
        scRaw.verbatimQuote,
        scRaw.verbatim_quote,
        scRaw.quote,
        scRaw.excerpt,
        highlights[0],
        sectionHeading
      );
      const regions = Array.isArray(scRaw.regions)
        ? scRaw.regions.filter(isPlainRecord).map((reg, ri) => ({
            regionId: pickStr(reg.regionId, reg.region_id, reg.id, `reg-${ri + 1}`),
            ...(pickStr(reg.label, reg.title) ? { label: pickStr(reg.label, reg.title) } : {}),
            xPct: Math.max(0, Math.min(95, Number(reg.xPct) || 4)),
            yPct: Math.max(0, Math.min(95, Number(reg.yPct) || 26)),
            wPct: Math.max(5, Math.min(100, Number(reg.wPct) || 44)),
            hPct: Math.max(5, Math.min(100, Number(reg.hPct) || 56)),
          }))
        : undefined;

      normalizedScenes.push({
        sceneId,
        type,
        sourceRefId,
        sectionHeading,
        verbatimQuote,
        ...(highlights.length > 0 ? { highlights } : {}),
        ...(regions && regions.length > 0 ? { regions } : {}),
      });
    } else if (type === 'tradeoff_matrix') {
      const title = pickStr(scRaw.title, scRaw.heading, `${keyword} 設計トレードオフ比較`);
      const rawHeaders = Array.isArray(scRaw.optionHeaders)
        ? scRaw.optionHeaders
        : Array.isArray(scRaw.option_headers)
          ? scRaw.option_headers
          : Array.isArray(scRaw.headers)
            ? scRaw.headers
            : Array.isArray(scRaw.columns)
              ? scRaw.columns
              : [];
      const optionHeaders = rawHeaders
        .map((h) => (typeof h === 'string' ? h.trim() : isPlainRecord(h) ? pickStr(h.label, h.title, h.text) : String(h || '').trim()))
        .filter(Boolean)
        .slice(0, 4);
      while (optionHeaders.length < 2) {
        optionHeaders.push(optionHeaders.length === 0 ? '従来方式' : '採用方式');
      }

      const rawRows = Array.isArray(scRaw.rows)
        ? scRaw.rows.filter(isPlainRecord)
        : Array.isArray(scRaw.criteria)
          ? (scRaw.criteria as unknown[]).filter(isPlainRecord)
          : [];
      const rows = rawRows.map((r, ri) => {
        const rowId = pickStr(r.rowId, r.row_id, r.id, `r-${ri + 1}`);
        const criterion = pickStr(r.criterion, r.label, r.title, r.name, `評価軸 ${ri + 1}`);
        const rawCells = Array.isArray(r.cells)
          ? r.cells
          : Array.isArray(r.values)
            ? r.values
            : [];
        const cells = Array.from({ length: optionHeaders.length }, (_, ci) => {
          const cell = rawCells[ci];
          if (typeof cell === 'string' || typeof cell === 'number') {
            return { text: String(cell).trim() || '-', emphasis: 'neutral' as const };
          }
          if (isPlainRecord(cell)) {
            const emp = pickStr(cell.emphasis).toLowerCase();
            return {
              text: pickStr(cell.text, cell.value, cell.label, '-'),
              emphasis:
                emp === 'advantage' || emp === 'caution' || emp === 'neutral'
                  ? emp
                  : ('neutral' as const),
            };
          }
          return { text: '-', emphasis: 'neutral' as const };
        });
        return { rowId, criterion, cells };
      });
      if (rows.length === 0) return;

      const decisionRule = pickStr(
        scRaw.decisionRule,
        scRaw.decision_rule,
        scRaw.conclusion,
        scRaw.summary,
        `${keyword} の本番要件と運用コストに応じて選択する`
      );
      normalizedScenes.push({
        sceneId,
        type,
        title,
        optionHeaders,
        rows,
        decisionRule,
      });
    } else if (type === 'trace_log') {
      const title = pickStr(scRaw.title, scRaw.heading, `${keyword} 実行・通信トレース`);
      const provRaw = pickStr(scRaw.provenance).toUpperCase();
      const provenance = provRaw === 'CAPTURED' ? 'CAPTURED' : 'ILLUSTRATIVE';
      const layout = scRaw.layout === 'terminal_stream' ? 'terminal_stream' : 'protocol_exchange';
      const rawActors = Array.isArray(scRaw.actors)
        ? scRaw.actors.map((a) => String(a || '').trim()).filter(Boolean)
        : [];
      const actors =
        rawActors.length >= 2
          ? ([rawActors[0], rawActors[1]] as [string, string])
          : rawActors.length === 1
            ? ([rawActors[0], 'Target'] as [string, string])
            : undefined;

      const rawEntries = Array.isArray(scRaw.entries)
        ? scRaw.entries
        : Array.isArray(scRaw.logs)
          ? scRaw.logs
          : Array.isArray(scRaw.events)
            ? scRaw.events
            : [];
      const validDirs = new Set(['req', 'res', 'err', 'info']);
      const entries = rawEntries
        .map((eRaw, ei) => {
          if (typeof eRaw === 'string' && eRaw.trim()) {
            return {
              entryId: `tr-${ei + 1}`,
              timestampLabel: `+${ei * 15}ms`,
              direction: 'info',
              headline: eRaw.trim(),
            };
          }
          if (!isPlainRecord(eRaw)) return null;
          const headline = pickStr(eRaw.headline, eRaw.message, eRaw.title, eRaw.line, eRaw.text);
          if (!headline) return null;
          const rawDir = pickStr(eRaw.direction, eRaw.dir, eRaw.kind, 'info').toLowerCase();
          const direction = validDirs.has(rawDir)
            ? rawDir
            : rawDir.startsWith('req')
              ? 'req'
              : rawDir.startsWith('res')
                ? 'res'
                : rawDir.startsWith('err')
                  ? 'err'
                  : 'info';
          const payload = pickStr(eRaw.payload, eRaw.body, eRaw.detail, eRaw.data);
          return {
            entryId: pickStr(eRaw.entryId, eRaw.entry_id, eRaw.id, `tr-${ei + 1}`),
            timestampLabel: pickStr(eRaw.timestampLabel, eRaw.timestamp_label, eRaw.timestamp, `+${ei * 15}ms`),
            direction,
            headline,
            ...(payload ? { payload } : {}),
          };
        })
        .filter(Boolean);

      if (entries.length === 0) return;
      normalizedScenes.push({
        sceneId,
        type,
        title,
        provenance,
        layout,
        ...(actors ? { actors } : {}),
        entries,
      });
    }
  });

  // Extract nested chapter beats/turns before deciding if payload has dialogue
  const extractNestedBeatsFromChapters = (chArr: unknown[]): unknown[] => {
    const out: unknown[] = [];
    chArr.forEach((cRaw, ci) => {
      if (!isPlainRecord(cRaw)) return;
      const chId = pickStr(cRaw.chapterId, cRaw.chapter_id, cRaw.id, `ch-${String(ci + 1).padStart(2, '0')}`);
      const nested = Array.isArray(cRaw.beats)
        ? cRaw.beats
        : Array.isArray(cRaw.turns)
          ? cRaw.turns
          : [];
      nested.forEach((item) => {
        if (isPlainRecord(item)) {
          out.push({ chapterId: chId, ...item });
        }
      });
    });
    return out;
  };

  const directBeats =
    Array.isArray(doc.beats) && doc.beats.length > 0
      ? doc.beats
      : Array.isArray(prev?.beats) && (prev!.beats as unknown[]).length > 0
        ? (prev!.beats as unknown[])
        : [];
  const rawBeatsArr =
    directBeats.length > 0 ? directBeats : extractNestedBeatsFromChapters(rawChaptersArr);

  if (normalizedScenes.length === 0) {
    if (rawBeatsArr.length >= 2) {
      normalizedScenes.push({
        sceneId: 'sc-spot-fallback',
        type: 'source_spotlight',
        sourceRefId: defaultSourceRefId,
        sectionHeading: `${keyword} — Core Design & Key Takeaways`,
        verbatimQuote: `${focusAngle}（${normalizedSources[0].title}）`,
        highlights: [keyword, focusAngle],
        regions: [{ regionId: 'reg-1', label: 'Key Point', xPct: 6, yPct: 28, wPct: 88, hPct: 54 }],
      });
    } else {
      return {
        ...doc,
        schemaVersion: '1.0',
        episodeMeta,
        sources: normalizedSources,
      };
    }
  }

  const sceneById = new Map<string, Record<string, unknown>>();
  normalizedScenes.forEach((sc) => sceneById.set(String(sc.sceneId), sc));

  // 4. Normalize chapters[]
  const usedChapterIds = new Set<string>();
  let normalizedChapters = rawChaptersArr
    .filter(isPlainRecord)
    .map((c, idx) => {
      let chapterId = pickStr(c.chapterId, c.chapter_id, c.id, `ch-${String(idx + 1).padStart(2, '0')}`);
      if (usedChapterIds.has(chapterId)) {
        chapterId = `${chapterId}-${idx + 1}`;
      }
      usedChapterIds.add(chapterId);
      return {
        chapterId,
        indexLabel: String(idx + 1).padStart(2, '0'),
        title: pickStr(c.title, c.heading, c.name, `チャプター ${idx + 1}`),
      };
    });

  if (normalizedChapters.length < 2) {
    normalizedChapters = [
      {
        chapterId: normalizedChapters[0]?.chapterId || 'ch-01',
        indexLabel: '01',
        title: normalizedChapters[0]?.title || `${keyword} の背景課題と基本構造`,
      },
      {
        chapterId: normalizedChapters[0]?.chapterId === 'ch-02' ? 'ch-02-b' : 'ch-02',
        indexLabel: '02',
        title: '実装コード差分と運用トレードオフ',
      },
    ];
  }

  const chapterOrderMap = new Map<string, number>();
  normalizedChapters.forEach((c, idx) => chapterOrderMap.set(c.chapterId, idx));

  const codeMorphUseCounts = new Map<string, number>();
  const normalizedBeatsPrelim: Array<{ beat: Record<string, unknown>; chOrder: number; origIdx: number }> = [];

  rawBeatsArr.forEach((bRaw, idx) => {
    if (!isPlainRecord(bRaw)) return;
    const spokenRaw = pickStr(
      bRaw.spokenText,
      bRaw.spoken_text,
      bRaw.text,
      bRaw.dialogue,
      bRaw.narration,
      bRaw.subtitleText,
      bRaw.subtitle_text
    );
    const subtitleRaw = pickStr(
      bRaw.subtitleText,
      bRaw.subtitle_text,
      bRaw.subtitle,
      bRaw.caption,
      bRaw.summary,
      spokenRaw.slice(0, 76)
    );
    if (!spokenRaw || !subtitleRaw) return;

    const rawSpeaker = pickStr(bRaw.speaker, bRaw.role).toLowerCase();
    let speaker: DeepDiveSpeaker;
    if (
      rawSpeaker === 'kai' ||
      rawSpeaker === 'hosta' ||
      rawSpeaker === 'host_a' ||
      rawSpeaker === 'architect' ||
      rawSpeaker.includes('カイ')
    ) {
      speaker = 'kai';
    } else if (
      rawSpeaker === 'mio' ||
      rawSpeaker === 'hostb' ||
      rawSpeaker === 'host_b' ||
      rawSpeaker === 'reviewer' ||
      rawSpeaker.includes('ミオ')
    ) {
      speaker = 'mio';
    } else {
      speaker = idx % 2 === 0 ? 'mio' : 'kai';
    }

    const rawVis = isPlainRecord(bRaw.visual) ? { ...bRaw.visual } : {};
    const requestedSceneId = pickStr(bRaw.sceneId, bRaw.scene_id, rawVis.sceneId);
    const requestedType = normalizeSceneType(
      rawVis.sceneType ?? rawVis.scene_type ?? bRaw.sceneType ?? bRaw.scene_type
    );

    let targetScene = requestedSceneId ? sceneById.get(requestedSceneId) : undefined;
    if (!targetScene && requestedType) {
      targetScene = normalizedScenes.find((s) => s.type === requestedType);
    }
    if (!targetScene) {
      targetScene = normalizedScenes[Math.min(normalizedScenes.length - 1, idx % normalizedScenes.length)];
    }
    const sceneId = String(targetScene.sceneId);
    const sceneType = targetScene.type as ScenePrimitiveType;

    let visual: Record<string, unknown> = { ...rawVis, sceneType };
    if (sceneType === 'arch_flow') {
      const validNodes = new Set(
        ((targetScene.nodes as Array<Record<string, unknown>>) || []).map((n) => String(n.nodeId))
      );
      const validEdges = new Set(
        ((targetScene.edges as Array<Record<string, unknown>>) || []).map((e) => String(e.edgeId))
      );
      const activeNodeIds = Array.isArray(rawVis.activeNodeIds)
        ? rawVis.activeNodeIds.map(String).filter((id) => validNodes.has(id))
        : [];
      const activeEdgeIds = Array.isArray(rawVis.activeEdgeIds)
        ? rawVis.activeEdgeIds.map(String).filter((id) => validEdges.has(id))
        : [];
      const calloutRaw = isPlainRecord(rawVis.callout) ? rawVis.callout : null;
      const calloutTarget = calloutRaw ? pickStr(calloutRaw.targetNodeId, calloutRaw.nodeId) : '';
      const calloutText = calloutRaw ? pickStr(calloutRaw.text, calloutRaw.label) : '';
      visual = {
        sceneType: 'arch_flow',
        activeNodeIds: activeNodeIds.length > 0 ? activeNodeIds : Array.from(validNodes).slice(0, 2),
        activeEdgeIds,
        packetFlow: rawVis.packetFlow !== false,
        dimInactive: rawVis.dimInactive !== false,
        ...(calloutTarget && validNodes.has(calloutTarget) && calloutText
          ? { callout: { targetNodeId: calloutTarget, text: calloutText } }
          : {}),
      };
    } else if (sceneType === 'code_morph') {
      const snaps = (targetScene.snapshots as Array<{ snapshotId: string; code: string }>) || [];
      const useCount = codeMorphUseCounts.get(sceneId) || 0;
      codeMorphUseCounts.set(sceneId, useCount + 1);
      const reqSnap = pickStr(rawVis.snapshotId, rawVis.snapshot_id);
      const matchedSnap =
        snaps.find((s) => s.snapshotId === reqSnap) ||
        snaps[Math.min(snaps.length - 1, useCount)] ||
        snaps[0];
      const maxLine = Math.max(1, matchedSnap.code.split('\n').length);
      const focusLineRanges = Array.isArray(rawVis.focusLineRanges)
        ? rawVis.focusLineRanges
            .map((rng) => {
              if (!Array.isArray(rng) || rng.length < 2) return null;
              const a = Math.max(1, Math.min(maxLine, Math.round(Number(rng[0]) || 1)));
              const b = Math.max(a, Math.min(maxLine, Math.round(Number(rng[1]) || a)));
              return [a, b] as [number, number];
            })
            .filter(Boolean)
        : undefined;

      let inspectorNote: { heading: string; points: string[] } | undefined;
      if (typeof rawVis.inspectorNote === 'string' && rawVis.inspectorNote.trim()) {
        inspectorNote = { heading: 'Code Focus', points: [rawVis.inspectorNote.trim()] };
      } else if (isPlainRecord(rawVis.inspectorNote)) {
        const pts = Array.isArray(rawVis.inspectorNote.points)
          ? rawVis.inspectorNote.points.map((p) => String(p || '').trim()).filter(Boolean)
          : [];
        const heading = pickStr(rawVis.inspectorNote.heading, rawVis.inspectorNote.title, 'Code Focus');
        if (pts.length > 0) {
          inspectorNote = { heading, points: pts.slice(0, 4) };
        }
      }

      visual = {
        sceneType: 'code_morph',
        snapshotId: matchedSnap.snapshotId,
        ...(focusLineRanges && focusLineRanges.length > 0 ? { focusLineRanges } : {}),
        ...(inspectorNote ? { inspectorNote } : {}),
      };
    } else if (sceneType === 'source_spotlight') {
      const regions = (targetScene.regions as Array<{ regionId: string }> | undefined) || [];
      const reqReg = pickStr(rawVis.activeRegionId, rawVis.active_region_id);
      const validReg = regions.some((r) => r.regionId === reqReg)
        ? reqReg
        : regions[0]?.regionId || null;
      visual = {
        sceneType: 'source_spotlight',
        activeRegionId: validReg,
        ...(pickStr(rawVis.annotationText, rawVis.annotation_text, rawVis.note)
          ? { annotationText: pickStr(rawVis.annotationText, rawVis.annotation_text, rawVis.note) }
          : {}),
      };
    } else if (sceneType === 'tradeoff_matrix') {
      const allRowIds = ((targetScene.rows as Array<{ rowId: string }>) || []).map((r) => r.rowId);
      const reqRows = Array.isArray(rawVis.visibleRowIds)
        ? rawVis.visibleRowIds.map(String).filter((id) => allRowIds.includes(id))
        : [];
      const visibleRowIds = reqRows.length > 0 ? reqRows : allRowIds;
      const reqActiveRow = pickStr(rawVis.activeRowId, rawVis.active_row_id);
      visual = {
        sceneType: 'tradeoff_matrix',
        visibleRowIds,
        activeRowId: visibleRowIds.includes(reqActiveRow)
          ? reqActiveRow
          : visibleRowIds[visibleRowIds.length - 1],
        ...(typeof rawVis.activeOptionIndex === 'number'
          ? { activeOptionIndex: rawVis.activeOptionIndex }
          : {}),
        showDecisionRule: Boolean(rawVis.showDecisionRule ?? true),
      };
    } else if (sceneType === 'trace_log') {
      const allEntryIds = ((targetScene.entries as Array<{ entryId: string }>) || []).map(
        (e) => e.entryId
      );
      const reqEntries = Array.isArray(rawVis.visibleEntryIds)
        ? rawVis.visibleEntryIds.map(String).filter((id) => allEntryIds.includes(id))
        : [];
      const visibleEntryIds = reqEntries.length > 0 ? reqEntries : allEntryIds;
      const reqActive = pickStr(rawVis.activeEntryId, rawVis.active_entry_id);
      const activeEntryId = visibleEntryIds.includes(reqActive)
        ? reqActive
        : visibleEntryIds[visibleEntryIds.length - 1] || allEntryIds[0];
      const highlightTokens = Array.isArray(rawVis.highlightTokens)
        ? rawVis.highlightTokens.map((t) => String(t || '').trim()).filter(Boolean)
        : undefined;
      visual = {
        sceneType: 'trace_log',
        visibleEntryIds,
        activeEntryId,
        ...(highlightTokens && highlightTokens.length > 0 ? { highlightTokens } : {}),
      };
    }

    const reqChId = pickStr(bRaw.chapterId, bRaw.chapter_id);
    let chOrder: number;
    let chapterId: string;
    if (reqChId && chapterOrderMap.has(reqChId)) {
      chapterId = reqChId;
      chOrder = chapterOrderMap.get(reqChId)!;
    } else {
      const proportionalIdx = Math.min(
        normalizedChapters.length - 1,
        Math.floor((idx / Math.max(1, rawBeatsArr.length)) * normalizedChapters.length)
      );
      chapterId = normalizedChapters[proportionalIdx].chapterId;
      chOrder = proportionalIdx;
    }

    normalizedBeatsPrelim.push({
      chOrder,
      origIdx: idx,
      beat: {
        beatId: `beat-${String(idx + 1).padStart(2, '0')}`,
        chapterId,
        speaker,
        spokenText: spokenRaw,
        subtitleText: subtitleRaw,
        sceneId,
        visual,
      },
    });
  });

  // Stable-sort beats by chapter order so monotonic chapter order invariant always holds
  normalizedBeatsPrelim.sort((a, b) => a.chOrder - b.chOrder || a.origIdx - b.origIdx);
  const sortedBeats: Array<Record<string, unknown>> = normalizedBeatsPrelim.map((item, idx) => ({
    ...item.beat,
    beatId: `beat-${String(idx + 1).padStart(2, '0')}`,
  }));

  if (sortedBeats.length === 2) {
    const lastB = sortedBeats[1];
    sortedBeats.push({
      ...lastB,
      beatId: 'beat-03',
      speaker: lastB.speaker === 'kai' ? 'mio' : 'kai',
      spokenText: `ここまでの${keyword}の設計思想と運用ポイントを整理すると、${focusAngle}を軸に使い分けるのが実践的ですね。`,
      subtitleText: `まとめ：${keyword} の実践判断基準`,
    });
  }

  // Ensure every chapter has >= 1 beat AND at least 2 chapters exist
  if (sortedBeats.length >= 2) {
    const usedChSet = new Set(sortedBeats.map((b) => String(b.chapterId)));
    let activeChapters = normalizedChapters.filter((c) => usedChSet.has(c.chapterId));
    if (activeChapters.length < 2) {
      // Split beats across the first two chapters
      const chA = normalizedChapters[0];
      const chB = normalizedChapters[1];
      const splitAt = Math.max(1, Math.floor(sortedBeats.length / 2));
      sortedBeats.forEach((b, idx) => {
        b.chapterId = idx < splitAt ? chA.chapterId : chB.chapterId;
      });
      activeChapters = [chA, chB];
    }
    normalizedChapters = activeChapters.map((c, idx) => ({
      ...c,
      indexLabel: String(idx + 1).padStart(2, '0'),
    }));
  }

  return {
    schemaVersion: '1.0',
    episodeMeta,
    sources: normalizedSources,
    chapters: normalizedChapters,
    scenes: normalizedScenes,
    beats: sortedBeats,
  };
}

export function validateSceneScript(
  raw: unknown
): { ok: true; data: SceneScript } | { ok: false; issues: string[] } {
  const issues: string[] = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, issues: ['Root value must be a JSON object.'] };
  }

  const doc = raw as Record<string, unknown>;
  if (doc.schemaVersion !== '1.0') {
    issues.push(`schemaVersion must be "1.0" (received ${JSON.stringify(doc.schemaVersion)}).`);
  }

  const meta = doc.episodeMeta as Record<string, unknown> | undefined;
  if (!meta || typeof meta !== 'object') {
    issues.push('episodeMeta object is required.');
  } else {
    if (!isNonEmptyString(meta.keyword)) issues.push('episodeMeta.keyword is required.');
    if (!isNonEmptyString(meta.title)) issues.push('episodeMeta.title is required.');
  }

  const sources = Array.isArray(doc.sources) ? doc.sources : [];
  if (sources.length === 0) {
    issues.push('sources[] must contain at least 1 primary source.');
  }

  const chapters = Array.isArray(doc.chapters) ? doc.chapters : [];
  if (chapters.length < 2) {
    issues.push('chapters[] must contain at least 2 chapters.');
  }

  const scenes = Array.isArray(doc.scenes) ? doc.scenes : [];
  if (scenes.length === 0) {
    issues.push('scenes[] must contain at least 1 scene definition.');
  }

  const beats = Array.isArray(doc.beats) ? doc.beats : [];
  if (beats.length < 3) {
    issues.push('beats[] must contain at least 3 beats.');
  }

  if (issues.length > 0) {
    return { ok: false, issues };
  }

  const sourceIds = new Set<string>();
  sources.forEach((s: Record<string, unknown>, idx: number) => {
    if (!isNonEmptyString(s?.refId)) {
      issues.push(`sources[${idx}].refId is required.`);
    } else {
      const refId = s.refId.trim();
      if (sourceIds.has(refId)) {
        issues.push(`Duplicate source refId "${refId}" at sources[${idx}].`);
      }
      sourceIds.add(refId);
    }
    if (!isNonEmptyString(s?.title)) issues.push(`sources[${idx}].title is required.`);
    if (!isNonEmptyString(s?.url) || !/^https?:\/\//i.test(s.url.trim())) {
      issues.push(`sources[${idx}].url must be a valid http(s) URL.`);
    }
  });

  const chapterIndexMap = new Map<string, number>();
  chapters.forEach((c: Record<string, unknown>, idx: number) => {
    if (!isNonEmptyString(c?.chapterId)) {
      issues.push(`chapters[${idx}].chapterId is required.`);
    } else {
      const chId = c.chapterId.trim();
      if (chapterIndexMap.has(chId)) {
        issues.push(`Duplicate chapterId "${chId}" at chapters[${idx}].`);
      } else {
        chapterIndexMap.set(chId, idx);
      }
    }
    if (!isNonEmptyString(c?.title)) {
      issues.push(`chapters[${idx}].title is required.`);
    }
  });

  const sceneMap = new Map<string, SceneDefinition>();
  const normalizedScenes: SceneDefinition[] = [];
  scenes.forEach((scRaw: unknown, idx: number) => {
    if (!scRaw || typeof scRaw !== 'object' || Array.isArray(scRaw)) {
      issues.push(`scenes[${idx}] must be an object.`);
      return;
    }
    const sc = scRaw as Record<string, unknown>;
    if (!isNonEmptyString(sc.sceneId)) {
      issues.push(`scenes[${idx}].sceneId is required.`);
      return;
    }
    const sceneId = sc.sceneId.trim();
    if (sceneMap.has(sceneId)) {
      issues.push(`Duplicate sceneId "${sceneId}" at scenes[${idx}].`);
      return;
    }
    const type = sc.type as ScenePrimitiveType;
    if (
      type !== 'arch_flow' &&
      type !== 'code_morph' &&
      type !== 'source_spotlight' &&
      type !== 'tradeoff_matrix' &&
      type !== 'trace_log'
    ) {
      issues.push(`Scene "${sceneId}" has unsupported type "${String(sc.type)}".`);
      return;
    }

    const issueCountBeforeScene = issues.length;
    if (type === 'arch_flow') {
      if (!isNonEmptyString(sc.title)) {
        issues.push(`ArchFlow scene "${sceneId}" requires title.`);
      }
      const nodes = Array.isArray(sc.nodes) ? sc.nodes : [];
      if (!Array.isArray(sc.edges)) {
        issues.push(`ArchFlow scene "${sceneId}" requires edges[] array.`);
      }
      const edges = Array.isArray(sc.edges) ? sc.edges : [];
      if (nodes.length < 2 || nodes.length > 8) {
        issues.push(`ArchFlow scene "${sceneId}" must have 2..8 nodes (got ${nodes.length}).`);
      }
      const nodeIds = new Set<string>();
      nodes.forEach((n: unknown, ni: number) => {
        if (!n || typeof n !== 'object') {
          issues.push(`ArchFlow scene "${sceneId}" nodes[${ni}] must be an object.`);
          return;
        }
        const nr = n as Record<string, unknown>;
        if (!isNonEmptyString(nr.nodeId) || !isNonEmptyString(nr.label)) {
          issues.push(`ArchFlow scene "${sceneId}" nodes[${ni}] requires nodeId and label.`);
          return;
        }
        nodeIds.add(nr.nodeId.trim());
      });
      edges.forEach((e: unknown, ei: number) => {
        if (!e || typeof e !== 'object') {
          issues.push(`ArchFlow scene "${sceneId}" edges[${ei}] must be an object.`);
          return;
        }
        const er = e as Record<string, unknown>;
        const fromId = isNonEmptyString(er.from) ? er.from.trim() : '';
        const toId = isNonEmptyString(er.to) ? er.to.trim() : '';
        if (!nodeIds.has(fromId) || !nodeIds.has(toId)) {
          issues.push(
            `ArchFlow scene "${sceneId}" edges[${ei}] references unknown nodeId (${String(er.from)} -> ${String(er.to)}).`
          );
        }
      });
    } else if (type === 'code_morph') {
      if (!isNonEmptyString(sc.filePath)) {
        issues.push(`CodeMorph scene "${sceneId}" requires filePath.`);
      }
      if (!isNonEmptyString(sc.language)) {
        issues.push(`CodeMorph scene "${sceneId}" requires language string.`);
      }
      const snaps = Array.isArray(sc.snapshots) ? sc.snapshots : [];
      if (snaps.length === 0) {
        issues.push(`CodeMorph scene "${sceneId}" must have at least 1 snapshot.`);
      }
      snaps.forEach((snapRaw: unknown, si: number) => {
        if (!snapRaw || typeof snapRaw !== 'object') {
          issues.push(`CodeMorph scene "${sceneId}" snapshots[${si}] must be an object.`);
          return;
        }
        const snap = snapRaw as Record<string, unknown>;
        if (!isNonEmptyString(snap.snapshotId)) {
          issues.push(`CodeMorph scene "${sceneId}" snapshots[${si}].snapshotId is required.`);
        }
        if (typeof snap.code !== 'string') {
          issues.push(`CodeMorph scene "${sceneId}" snapshots[${si}].code must be a string.`);
          return;
        }
        const lines = snap.code.split(/\r?\n/);
        if (lines.length > MAX_CODE_LINES) {
          issues.push(
            `CodeMorph scene "${sceneId}" snapshot "${String(snap.snapshotId)}" has ${lines.length} lines (max ${MAX_CODE_LINES}).`
          );
        }
        lines.forEach((ln, li) => {
          if (ln.length > MAX_CODE_LINE_CHARS) {
            issues.push(
              `CodeMorph scene "${sceneId}" snapshot "${String(snap.snapshotId)}" line ${li + 1} is ${ln.length} chars (max ${MAX_CODE_LINE_CHARS}).`
            );
          }
        });
      });
    } else if (type === 'source_spotlight') {
      const srcRef = isNonEmptyString(sc.sourceRefId) ? sc.sourceRefId.trim() : '';
      if (!srcRef || !sourceIds.has(srcRef)) {
        issues.push(
          `SourceSpotlight scene "${sceneId}" references unknown sourceRefId "${String(sc.sourceRefId)}".`
        );
      }
      if (!isNonEmptyString(sc.verbatimQuote)) {
        issues.push(`SourceSpotlight scene "${sceneId}" requires verbatimQuote.`);
      }
    } else if (type === 'tradeoff_matrix') {
      if (!isNonEmptyString(sc.title)) {
        issues.push(`TradeoffMatrix scene "${sceneId}" requires title.`);
      }
      const headers = Array.isArray(sc.optionHeaders) ? sc.optionHeaders : [];
      const rows = Array.isArray(sc.rows) ? sc.rows : [];
      if (headers.length < 2 || headers.length > 4) {
        issues.push(
          `TradeoffMatrix scene "${sceneId}" optionHeaders must have 2..4 columns (got ${headers.length}).`
        );
      }
      if (rows.length === 0) {
        issues.push(`TradeoffMatrix scene "${sceneId}" requires at least 1 row.`);
      }
      rows.forEach((rRaw: unknown, ri: number) => {
        if (!rRaw || typeof rRaw !== 'object') {
          issues.push(`TradeoffMatrix scene "${sceneId}" rows[${ri}] must be an object.`);
          return;
        }
        const r = rRaw as Record<string, unknown>;
        const cells = Array.isArray(r.cells) ? r.cells : [];
        if (cells.length !== headers.length) {
          issues.push(
            `TradeoffMatrix scene "${sceneId}" row "${String(r.rowId)}" has ${cells.length} cells but optionHeaders has ${headers.length}.`
          );
        }
      });
      if (!isNonEmptyString(sc.decisionRule)) {
        issues.push(`TradeoffMatrix scene "${sceneId}" requires decisionRule.`);
      }
    } else if (type === 'trace_log') {
      if (!isNonEmptyString(sc.title)) {
        issues.push(`TraceLog scene "${sceneId}" requires title.`);
      }
      if (sc.provenance !== 'CAPTURED' && sc.provenance !== 'ILLUSTRATIVE') {
        issues.push(
          `TraceLog scene "${sceneId}" provenance must be "CAPTURED" or "ILLUSTRATIVE".`
        );
      }
      const entries = Array.isArray(sc.entries) ? sc.entries : [];
      if (entries.length === 0) {
        issues.push(`TraceLog scene "${sceneId}" requires at least 1 entry.`);
      }
    }

    if (issues.length === issueCountBeforeScene) {
      let cleanScene: SceneDefinition;
      if (type === 'arch_flow') {
        const sTyped = scRaw as ArchFlowScene;
        cleanScene = {
          ...sTyped,
          sceneId,
          title: sTyped.title.trim(),
          zones: sTyped.zones?.map((z) => ({ ...z, zoneId: z.zoneId.trim() })),
          nodes: sTyped.nodes.map((n) => ({
            ...n,
            nodeId: n.nodeId.trim(),
            zoneId: isNonEmptyString(n.zoneId) ? n.zoneId.trim() : undefined,
          })),
          edges: (Array.isArray(sTyped.edges) ? sTyped.edges : []).map((e, ei) => ({
            ...e,
            edgeId: isNonEmptyString(e.edgeId) ? e.edgeId.trim() : `edge-${ei + 1}`,
            from: e.from.trim(),
            to: e.to.trim(),
          })),
        };
      } else if (type === 'code_morph') {
        const sTyped = scRaw as CodeMorphScene;
        cleanScene = {
          ...sTyped,
          sceneId,
          filePath: sTyped.filePath.trim(),
          language: sTyped.language.trim().toLowerCase() as SupportedCodeLanguage,
          snapshots: sTyped.snapshots.map((sn) => ({
            ...sn,
            snapshotId: sn.snapshotId.trim(),
            tabLabel: isNonEmptyString(sn.tabLabel) ? sn.tabLabel.trim() : sn.snapshotId.trim(),
          })),
        };
      } else if (type === 'source_spotlight') {
        const sTyped = scRaw as SourceSpotlightScene;
        cleanScene = {
          ...sTyped,
          sceneId,
          sourceRefId: sTyped.sourceRefId.trim(),
        };
      } else {
        cleanScene = { ...(scRaw as SceneDefinition), sceneId };
      }
      sceneMap.set(sceneId, cleanScene);
      normalizedScenes.push(cleanScene);
    }
  });

  const chapterBeatCounts = new Map<string, number>();
  let lastChapterOrder = -1;

  beats.forEach((bRaw: unknown, idx: number) => {
    if (!bRaw || typeof bRaw !== 'object' || Array.isArray(bRaw)) {
      issues.push(`beats[${idx}] must be an object.`);
      return;
    }
    const b = bRaw as Record<string, unknown>;
    const beatId = isNonEmptyString(b.beatId) ? b.beatId.trim() : `beat-${idx + 1}`;
    const chId = isNonEmptyString(b.chapterId) ? b.chapterId.trim() : '';
    if (!chId || !chapterIndexMap.has(chId)) {
      issues.push(`Beat "${beatId}" references unknown chapterId "${String(b.chapterId)}".`);
    } else {
      const chOrder = chapterIndexMap.get(chId)!;
      if (chOrder < lastChapterOrder) {
        issues.push(
          `Beat "${beatId}" chapterId "${chId}" appears out of chapter order (beats must follow chapters[] monotonically).`
        );
      } else {
        lastChapterOrder = chOrder;
      }
      chapterBeatCounts.set(chId, (chapterBeatCounts.get(chId) || 0) + 1);
    }
    if (b.speaker !== 'kai' && b.speaker !== 'mio') {
      issues.push(`Beat "${beatId}" speaker must be "kai" or "mio".`);
    }
    if (!isNonEmptyString(b.spokenText)) {
      issues.push(`Beat "${beatId}" spokenText is required.`);
    }
    if (!isNonEmptyString(b.subtitleText)) {
      issues.push(`Beat "${beatId}" subtitleText is required.`);
    }
    const targetSceneId = isNonEmptyString(b.sceneId) ? b.sceneId.trim() : '';
    if (!targetSceneId || !sceneMap.has(targetSceneId)) {
      issues.push(`Beat "${beatId}" references unknown or invalid sceneId "${String(b.sceneId)}".`);
      return;
    }

    const scene = sceneMap.get(targetSceneId)!;
    const vis = b.visual as Record<string, unknown> | undefined;
    if (!vis || typeof vis !== 'object' || Array.isArray(vis)) {
      issues.push(`Beat "${beatId}" visual object is required.`);
      return;
    }
    if (vis.sceneType !== scene.type) {
      issues.push(
        `Beat "${beatId}" visual.sceneType "${String(vis.sceneType)}" does not match scene "${scene.sceneId}" type "${scene.type}".`
      );
      return;
    }

    if (scene.type === 'code_morph') {
      const snapId = isNonEmptyString(vis.snapshotId) ? vis.snapshotId.trim() : '';
      const okSnap = scene.snapshots.some((s) => s && s.snapshotId === snapId);
      if (!okSnap) {
        issues.push(
          `Beat "${beatId}" references unknown snapshotId "${String(vis.snapshotId)}" in scene "${scene.sceneId}".`
        );
      }
    } else if (scene.type === 'tradeoff_matrix') {
      if (!Array.isArray(vis.visibleRowIds) || vis.visibleRowIds.length === 0) {
        issues.push(`Beat "${beatId}" tradeoff_matrix visual.visibleRowIds must be non-empty.`);
      }
    } else if (scene.type === 'trace_log') {
      if (!Array.isArray(vis.visibleEntryIds) || vis.visibleEntryIds.length === 0) {
        issues.push(`Beat "${beatId}" trace_log visual.visibleEntryIds must be non-empty.`);
      }
      if (!isNonEmptyString(vis.activeEntryId)) {
        issues.push(`Beat "${beatId}" trace_log visual.activeEntryId is required.`);
      }
    }
  });

  chapterIndexMap.forEach((chIdx, chId) => {
    if ((chapterBeatCounts.get(chId) || 0) === 0) {
      issues.push(`chapters[${chIdx}] ("${chId}") has no beats assigned in beats[].`);
    }
  });

  if (issues.length > 0) {
    return { ok: false, issues };
  }

  // Normalize defaults cleanly across definitions AND references
  const normalizedMeta = meta!;
  const cleanTitle = String(normalizedMeta.title).trim();
  const prefixedTitle = cleanTitle.startsWith('[Deep Dive]')
    ? cleanTitle
    : `[Deep Dive] ${cleanTitle}`;

  const normalized: SceneScript = {
    schemaVersion: '1.0',
    episodeMeta: {
      episodeId: isNonEmptyString(normalizedMeta.episodeId)
        ? normalizedMeta.episodeId.trim()
        : `dd-${Date.now()}`,
      keyword: String(normalizedMeta.keyword).trim(),
      focusAngle: isNonEmptyString(normalizedMeta.focusAngle)
        ? normalizedMeta.focusAngle.trim()
        : '内部構造・コード実装・運用トレードオフの深堀り',
      title: prefixedTitle,
      recordedAt: isNonEmptyString(normalizedMeta.recordedAt)
        ? normalizedMeta.recordedAt
        : new Date().toISOString(),
      fps: 30,
      width: 1920,
      height: 1080,
      theme: normalizedMeta.theme === 'paper_light' ? 'paper_light' : 'dark_chassis',
    },
    sources: (sources as DeepDiveSourceRef[]).map((s) => ({
      refId: s.refId.trim(),
      title: s.title.trim(),
      url: s.url.trim(),
      kind: s.kind || 'official_docs',
      accessedDate: isNonEmptyString(s.accessedDate)
        ? s.accessedDate
        : new Date().toISOString().slice(0, 10),
    })),
    chapters: (chapters as DeepDiveChapter[]).map((c, idx) => ({
      chapterId: c.chapterId.trim(),
      indexLabel: isNonEmptyString(c.indexLabel)
        ? c.indexLabel.trim()
        : String(idx + 1).padStart(2, '0'),
      title: c.title.trim(),
    })),
    scenes: normalizedScenes,
    beats: (beats as DeepDiveBeat[]).map((b, idx) => {
      const nextVis =
        b.visual.sceneType === 'code_morph'
          ? { ...b.visual, snapshotId: b.visual.snapshotId.trim() }
          : b.visual;
      return {
        ...b,
        beatId: isNonEmptyString(b.beatId)
          ? b.beatId.trim()
          : `beat-${String(idx + 1).padStart(2, '0')}`,
        chapterId: b.chapterId.trim(),
        sceneId: b.sceneId.trim(),
        spokenText: b.spokenText.trim(),
        subtitleText: b.subtitleText.trim(),
        visual: nextVis,
      };
    }),
  };

  return { ok: true, data: normalized };
}

export function sanitizeSpokenTextForTts(spokenText: string): string {
  return spokenText
    .replace(/`([^`]+)`/g, '$1')
    .replace(/https?:\/\/[^\s)]+/g, '公式URL')
    .replace(/\s*->\s*/g, ' から ')
    .replace(/\s*<->\s*/g, ' と ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function formatMmSsFromFrames(frame: number, fps = 30): string {
  const totalSec = Math.max(0, Math.floor(frame / fps));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

/**
 * Hydrates 30fps BeatTiming across all beats.
 * When `chapterDurationsSec` (measured from synthesized chapter audio blobs) is supplied,
 * beat durations within each chapter scale proportionally to match the exact audio track length!
 */
export function hydrateSceneScriptTiming(
  draft: SceneScript,
  chapterDurationsSec?: Record<string, number>
): HydratedDeepDiveBundle {
  const fps = draft.episodeMeta.fps || 30;

  // Group beats by chapterId to distribute chapter audio duration accurately when available
  const rawBeatEstimates = draft.beats.map((beat, idx) => {
    const nextBeat = draft.beats[idx + 1];
    const baseSpeechMs = Math.max(2800, Math.round(beat.spokenText.length * 118));
    let pauseAfterMs = 240;
    if (nextBeat && nextBeat.chapterId !== beat.chapterId) {
      pauseAfterMs = 520;
    } else if (nextBeat && nextBeat.speaker === beat.speaker) {
      pauseAfterMs = 160;
    }
    return { beat, baseSpeechMs, pauseAfterMs, totalMs: baseSpeechMs + pauseAfterMs };
  });

  const chapterTotalRawMs = new Map<string, number>();
  for (const item of rawBeatEstimates) {
    chapterTotalRawMs.set(
      item.beat.chapterId,
      (chapterTotalRawMs.get(item.beat.chapterId) || 0) + item.totalMs
    );
  }

  // Pre-compute chapter-exact frame allocations from cumulative boundaries so per-beat rounding never drifts
  const chapterIndicesMap = new Map<string, number[]>();
  rawBeatEstimates.forEach((item, idx) => {
    const list = chapterIndicesMap.get(item.beat.chapterId) || [];
    list.push(idx);
    chapterIndicesMap.set(item.beat.chapterId, list);
  });

  const beatDurationFrames = new Array<number>(rawBeatEstimates.length);
  const beatEffectiveMs = new Array<{ speechMs: number; pauseMs: number }>(rawBeatEstimates.length);

  chapterIndicesMap.forEach((indices, chId) => {
    const measuredChSec = chapterDurationsSec?.[chId];
    const chRawMs = chapterTotalRawMs.get(chId) || 1;
    const hasMeasured = typeof measuredChSec === 'number' && measuredChSec > 0.5 && chRawMs > 0;
    const targetChFrames = hasMeasured
      ? Math.max(indices.length * 15, Math.round(measuredChSec * fps))
      : 0;

    let cumRawMs = 0;
    let prevBoundaryFrame = 0;

    indices.forEach((beatIdx, pos) => {
      const item = rawBeatEstimates[beatIdx];
      if (hasMeasured) {
        const scale = (measuredChSec! * 1000) / chRawMs;
        cumRawMs += item.totalMs;
        const isLast = pos === indices.length - 1;
        const remainingBeats = indices.length - 1 - pos;
        const idealBoundary = isLast
          ? targetChFrames
          : Math.round((cumRawMs / chRawMs) * targetChFrames);
        const clampedBoundary = Math.min(
          targetChFrames - remainingBeats * 15,
          Math.max(prevBoundaryFrame + 15, idealBoundary)
        );
        const frames = clampedBoundary - prevBoundaryFrame;
        prevBoundaryFrame = clampedBoundary;
        const totalMs = Math.round((frames / fps) * 1000);
        const pauseMs = Math.min(Math.round(totalMs * 0.25), Math.round(item.pauseAfterMs * scale));
        beatDurationFrames[beatIdx] = frames;
        beatEffectiveMs[beatIdx] = {
          speechMs: Math.max(250, totalMs - pauseMs),
          pauseMs,
        };
      } else {
        const frames = Math.max(15, Math.round((item.totalMs / 1000) * fps));
        beatDurationFrames[beatIdx] = frames;
        beatEffectiveMs[beatIdx] = {
          speechMs: Math.max(400, item.totalMs - item.pauseAfterMs),
          pauseMs: item.pauseAfterMs,
        };
      }
    });
  });

  let cursorFrame = 0;
  const hydratedBeats: DeepDiveBeat[] = rawBeatEstimates.map((item, idx) => {
    const durationInFrames = beatDurationFrames[idx];
    const msInfo = beatEffectiveMs[idx];
    const timing: BeatTiming = {
      speechDurationMs: msInfo.speechMs,
      pauseAfterMs: msInfo.pauseMs,
      startFrame: cursorFrame,
      durationInFrames,
      endFrame: cursorFrame + durationInFrames,
    };
    cursorFrame += durationInFrames;

    return {
      ...item.beat,
      timing,
    };
  });

  const hydratedScript: SceneScript = {
    ...draft,
    beats: hydratedBeats,
  };

  const youtubeDescription = buildDeepDiveYoutubeDescription(hydratedScript, fps);

  return {
    script: hydratedScript,
    totalFrames: Math.max(1, cursorFrame),
    totalDurationSec: Math.max(1, Math.round(cursorFrame / fps)),
    youtubeDescription,
  };
}

export function buildDeepDiveYoutubeDescription(script: SceneScript, fps = 30): string {
  const chapterMap = new Map(script.chapters.map((c) => [c.chapterId, c]));
  const seenChapters = new Set<string>();
  const chapterLines: string[] = [];

  for (const beat of script.beats) {
    if (seenChapters.has(beat.chapterId)) continue;
    seenChapters.add(beat.chapterId);
    const ch = chapterMap.get(beat.chapterId);
    const startFrame = beat.timing?.startFrame ?? 0;
    const ts = chapterLines.length === 0 ? '00:00' : formatMmSsFromFrames(startFrame, fps);
    if (ch) {
      chapterLines.push(`${ts} ${ch.title}`);
    }
  }

  const d = new Date(script.episodeMeta.recordedAt);
  const dateStr = Number.isNaN(d.getTime())
    ? script.episodeMeta.recordedAt
    : `${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, '0')}/${String(
        d.getDate()
      ).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(
        d.getMinutes()
      ).padStart(2, '0')}`;

  const sourceLines = script.sources.map((s) => `・${s.title}\n  ${s.url}`);

  return [
    `${script.episodeMeta.keyword} を対象に、${script.episodeMeta.focusAngle} の観点から内部仕様・実装コード・運用トレードオフを深堀り解説したエピソードです。`,
    '',
    `収録日時: ${dateStr} / 生成: agentCast`,
    '',
    '【チャプター】',
    ...chapterLines,
    '',
    '【参照リンク】',
    ...sourceLines,
  ].join('\n');
}

/**
 * Maps SceneScript chapters & beats into PodcastEpisode EpisodeChapter[] so existing
 * multi-speaker TTS engines (Gemini TTS, OpenAI TTS, Web Speech) and YouTube/X publishers work natively.
 */
export function convertSceneScriptToPodcastChapters(
  script: SceneScript,
  settings: Pick<ExtensionSettings, 'hostAName' | 'hostBName'>
): EpisodeChapter[] {
  const sourceRefs: ChapterSourceRef[] = script.sources.map((s) => ({
    id: s.refId,
    source: detectSourceFromUrl(s.url) as SourceId,
    title: s.title,
    url: s.url,
  }));

  return script.chapters
    .map((ch, idx) => {
      const chBeats = script.beats.filter((b) => b.chapterId === ch.chapterId);
      const turns: DialogueTurn[] = chBeats.map((b) => ({
        id: b.beatId,
        speaker: b.speaker === 'kai' ? 'HostA' : 'HostB',
        speakerName:
          b.speaker === 'kai' ? settings.hostAName || 'カイ' : settings.hostBName || 'ミオ',
        text: b.subtitleText,
        spokenText: sanitizeSpokenTextForTts(b.spokenText),
      }));

      const durationSec = Math.max(
        6,
        Math.round(
          chBeats.reduce(
            (sum, b) =>
              sum +
              (b.timing
                ? (b.timing.speechDurationMs + b.timing.pauseAfterMs) / 1000
                : Math.max(3, b.spokenText.length * 0.12)),
            0
          )
        )
      );

      return {
        id: ch.chapterId,
        index: idx,
        title: ch.title,
        summary: chBeats.map((b) => b.subtitleText).slice(0, 2).join(' ／ '),
        sourceItems: idx === 0 ? sourceRefs : sourceRefs.slice(0, 2),
        turns,
        durationSec,
        hasAudioBlob: false,
      };
    })
    .filter((ch) => ch.turns.length > 0);
}

export function findBeatIndexAtFrame(beats: DeepDiveBeat[], frame: number): number {
  for (let i = 0; i < beats.length; i++) {
    const t = beats[i].timing;
    if (t && frame >= t.startFrame && frame < t.endFrame) {
      return i;
    }
  }
  return Math.max(0, beats.length - 1);
}

export const SAMPLE_DEEP_DIVE_DOSSIER = `# Technical Dossier: MCP Streamable HTTP Transport (2026-07-28 Spec)

## 1. 解決する本質的課題（Why & Historical Pain）
- 2024-11-05版の旧 HTTP+SSE は常時接続用の /sse と要求送信用の /messages の2エンドポイントに分かれ、ロードバランサ配下のスケールやServerless運用が困難だった。
- 2025-03-26〜2025-11-25版で単一エンドポイント /mcp へ統合されたが、Mcp-Session-Id と待受GETストリームが残っていた。2026-07-28版ではこれらを削除し、リクエスト完結型のステートレスWeb APIへ転換した。

## 2. 論理アーキテクチャと通信・状態遷移
- Zones: Agent Host / Edge Load Balancer / MCP Endpoint Cluster
- 単一エンドポイント POST /mcp に JSON-RPC を送信し、即答は application/json、進捗通知は当該リクエスト専用の text/event-stream で返却する。
- サーバ発の入力要求は常駐SSEではなく MRTR (InputRequiredResult) で返し、クライアントが inputResponses 付きで再POSTする。

## 3. 一次ソース証跡リスト
- [src-mcp-2025] Model Context Protocol Specification (2025-11-25) - Transports | rfc_spec | https://modelcontextprotocol.io/specification/2025-11-25/basic/transports
- [src-mcp-2026] MCP Streamable HTTP 2026-07-28 Revision Analysis | benchmark_article | https://claude-media.com/articles/mcp-streamable-http-transport-spec
`;

export function createSampleDeepDiveScript(episodeId = `dd-demo-${Date.now()}`): SceneScript {
  const nowIso = new Date().toISOString();
  return {
    schemaVersion: '1.0',
    episodeMeta: {
      episodeId,
      keyword: 'MCP Streamable HTTP (2026-07-28 Spec)',
      focusAngle: '旧HTTP+SSE・2025セッション方式から2026ステートレスPOST+MRTRへの設計転換',
      title: '[Deep Dive] MCP Streamable HTTPの変遷とステートレス運用設計',
      recordedAt: nowIso,
      fps: 30,
      width: 1920,
      height: 1080,
      theme: 'dark_chassis',
    },
    sources: [
      {
        refId: 'src-mcp-2025',
        title: 'Model Context Protocol Specification (2025-11-25) - Transports',
        url: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/transports',
        kind: 'rfc_spec',
        accessedDate: nowIso.slice(0, 10),
      },
      {
        refId: 'src-mcp-2026',
        title: 'MCP Streamable HTTP 2026-07-28 Revision — Stateless POST & MRTR',
        url: 'https://claude-media.com/articles/mcp-streamable-http-transport-spec',
        kind: 'benchmark_article',
        accessedDate: nowIso.slice(0, 10),
      },
    ],
    chapters: [
      { chapterId: 'ch-01', indexLabel: '01', title: '旧HTTP+SSEと常駐コネクションの壁' },
      { chapterId: 'ch-02', indexLabel: '02', title: '単一POST統合と2026-07-28版の脱セッション' },
      { chapterId: 'ch-03', indexLabel: '03', title: 'コード比較：Mcp-Session-Id廃止とMRTR' },
      { chapterId: 'ch-04', indexLabel: '04', title: '世代別の運用トレードオフと判断基準' },
    ],
    scenes: [
      {
        sceneId: 'sc-arch-overview',
        type: 'arch_flow',
        title: 'MCP リモート接続アーキテクチャと水平スケール経路',
        direction: 'LR',
        zones: [
          { zoneId: 'z-client', label: 'agent host' },
          { zoneId: 'z-edge', label: 'edge / load balancer' },
          { zoneId: 'z-server', label: 'mcp endpoint cluster' },
        ],
        nodes: [
          { nodeId: 'n-client', label: 'MCP Client', sublabel: 'POST /mcp', kind: 'client', zoneId: 'z-client' },
          { nodeId: 'n-lb', label: 'Edge Proxy / LB', sublabel: 'Round-Robin', kind: 'service', zoneId: 'z-edge' },
          { nodeId: 'n-worker-a', label: 'MCP Worker #1', sublabel: 'JSON or Req SSE', kind: 'worker', zoneId: 'z-server' },
          { nodeId: 'n-worker-b', label: 'MCP Worker #2', sublabel: 'Stateless Replica', kind: 'worker', zoneId: 'z-server' },
          { nodeId: 'n-state', label: 'Handle Store', sublabel: 'Tool-scoped KV', kind: 'store', zoneId: 'z-server' },
        ],
        edges: [
          { edgeId: 'e-c-lb', from: 'n-client', to: 'n-lb', protocolLabel: 'HTTPS POST' },
          { edgeId: 'e-lb-w1', from: 'n-lb', to: 'n-worker-a', protocolLabel: 'JSON-RPC' },
          { edgeId: 'e-lb-w2', from: 'n-lb', to: 'n-worker-b', protocolLabel: 'Any Replica' },
          { edgeId: 'e-w2-st', from: 'n-worker-b', to: 'n-state', protocolLabel: 'Explicit Handle', style: 'dashed' },
        ],
      },
      {
        sceneId: 'sc-spec-spotlight',
        type: 'source_spotlight',
        sourceRefId: 'src-mcp-2025',
        sectionHeading: 'Streamable HTTP > Single Endpoint Content-Type & 2026 Revision',
        verbatimQuote:
          'POST requests MUST include Accept: application/json, text/event-stream. The server responds with either application/json for immediate results or text/event-stream scoped strictly to that request.',
        highlights: [
          '1. Single Endpoint Rule: POST /mcp carries Accept: application/json, text/event-stream.',
          '2. 2026-07-28 Revision: Removes long-lived GET SSE (405) and protocol Mcp-Session-Id.',
        ],
        regions: [
          { regionId: 'reg-accept', label: '単一POST応答の動的切替規約', xPct: 4, yPct: 26, wPct: 44, hPct: 60 },
          { regionId: 'reg-2026-diff', label: '2026-07-28版で削除された2要素', xPct: 52, yPct: 26, wPct: 44, hPct: 60 },
        ],
      },
      {
        sceneId: 'sc-wire-trace',
        type: 'trace_log',
        title: '2026-07-28 Streamable HTTP ワイヤートレース（GET廃止とMRTR）',
        provenance: 'ILLUSTRATIVE',
        layout: 'protocol_exchange',
        actors: ['MCP Client (v2)', 'POST /mcp'],
        entries: [
          {
            entryId: 'tr-legacy-get',
            timestampLabel: '+0ms',
            direction: 'err',
            headline: 'GET /mcp -> 405 Method Not Allowed',
            payload: '旧世代の待受GETストリームは廃止（旧クライアント世代判別用にも405を返却）',
          },
          {
            entryId: 'tr-discover',
            timestampLabel: '+14ms',
            direction: 'req',
            headline: 'POST /mcp (Mcp-Method: tools/call)',
            payload: 'MCP-Protocol-Version: 2026-07-28 | Accept: application/json, text/event-stream',
          },
          {
            entryId: 'tr-mrtr',
            timestampLabel: '+48ms',
            direction: 'res',
            headline: '200 OK -> InputRequiredResult (MRTR)',
            payload: '{ "inputRequests": [{ "id": "confirm-deploy", "prompt": "Approve prod?" }] }',
          },
          {
            entryId: 'tr-resubmit',
            timestampLabel: '+1820ms',
            direction: 'req',
            headline: 'POST /mcp (Retry with inputResponses)',
            payload: 'SSE維持なしでクライアントが入力を添えて再POSTし、200 JSONで完結',
          },
        ],
      },
      {
        sceneId: 'sc-code-evolution',
        type: 'code_morph',
        filePath: 'src/mcp/http-endpoint.ts',
        language: 'typescript',
        runtimeTag: 'Fetch Handler',
        snapshots: [
          {
            snapshotId: 'snap-2025',
            tabLabel: '2025-11-25: Session + GET SSE',
            code: [
              'export async function handleMcp(req: Request): Promise<Response> {',
              "  if (req.method === 'GET') {",
              '    return openLongLivedServerPushSse(req);',
              '  }',
              "  const sid = req.headers.get('Mcp-Session-Id');",
              '  const session = sid ? await kv.getSession(sid) : null;',
              '  if (sid && !session) {',
              '    return new Response(null, { status: 404 }); // 再Initialize要求',
              '  }',
              '  const rpc = await req.json();',
              '  const out = await runWithSession(rpc, session);',
              '  return Response.json(out, {',
              "    headers: { 'Mcp-Session-Id': session?.id ?? issueUuid() }",
              '  });',
              '}',
            ].join('\n'),
          },
          {
            snapshotId: 'snap-2026',
            tabLabel: '2026-07-28: Stateless POST + MRTR',
            code: [
              'export async function handleMcp(req: Request): Promise<Response> {',
              "  if (req.method === 'GET' || req.method === 'DELETE') {",
              '    return new Response(null, { status: 405 }); // 常駐GET・Session廃止',
              '  }',
              '  const rpc = await req.json();',
              '  const step = await executeStatelessTool(rpc);',
              "  if (step.kind === 'needs_user_input') {",
              '    return Response.json({ inputRequests: step.requests }); // MRTR',
              '  }',
              "  if (step.kind === 'progress_stream') {",
              '    return new Response(step.sse, {',
              "      headers: { 'Content-Type': 'text/event-stream' }",
              '    }); // 切断＝当該リクエストのキャンセル合図',
              '  }',
              '  return Response.json(step.result);',
              '}',
            ].join('\n'),
          },
        ],
      },
      {
        sceneId: 'sc-version-matrix',
        type: 'tradeoff_matrix',
        title: 'MCP HTTP トランスポート 3世代の設計比較',
        optionHeaders: ['HTTP+SSE (2024-11)', 'Streamable (2025-11)', 'Streamable (2026-07)'],
        rows: [
          {
            rowId: 'r-ep',
            criterion: 'エンドポイント構成',
            cells: [
              { text: '/sse + /messages の2本', emphasis: 'caution' },
              { text: '/mcp 単一 (POST/GET/DELETE)', emphasis: 'neutral' },
              { text: '/mcp 単一 (POST完結)', emphasis: 'advantage' },
            ],
          },
          {
            rowId: 'r-sess',
            criterion: 'セッション状態保持',
            cells: [
              { text: 'SSE接続に強結合', emphasis: 'caution' },
              { text: 'Mcp-Session-Id (失効時404)', emphasis: 'neutral' },
              { text: 'プロトコル層は完全ステートレス', emphasis: 'advantage' },
            ],
          },
          {
            rowId: 'r-rev',
            criterion: 'サーバ発の入力要求',
            cells: [
              { text: '常駐SSE上へ逆方向送信', emphasis: 'neutral' },
              { text: 'GET/応答SSE上へ逆方向送信', emphasis: 'neutral' },
              { text: 'MRTR (InputRequiredResult再送)', emphasis: 'advantage' },
            ],
          },
          {
            rowId: 'r-cancel',
            criterion: '切断・再開の扱い',
            cells: [
              { text: '切断時に状態不整合が起きやすい', emphasis: 'caution' },
              { text: 'Last-Event-ID でGET再開', emphasis: 'neutral' },
              { text: 'SSE切断＝即キャンセル・新ID再送', emphasis: 'advantage' },
            ],
          },
        ],
        decisionRule:
          '新規リモートMCPサーバはオートスケール容易な 2026-07-28 ステートレスPOSTを基本とし、旧v1クライアント共存期間のみ 2025 セッション分岐を残す',
      },
    ],
    beats: [
      {
        beatId: 'beat-01',
        chapterId: 'ch-01',
        speaker: 'mio',
        spokenText:
          'リモートMCPサーバーをコンテナやServerlessで運用しようとすると、初期のHTTPプラスSSE方式はかなり扱いづらかったですよね。常時接続が前提だとロードバランサーの裏でスケールさせにくいのが悩みでした。',
        subtitleText: '課題：旧HTTP+SSEは常時接続とエンドポイント分離により、LB配下のオートスケールが困難',
        sceneId: 'sc-arch-overview',
        visual: {
          sceneType: 'arch_flow',
          activeNodeIds: ['n-client', 'n-lb'],
          activeEdgeIds: ['e-c-lb'],
          packetFlow: true,
          dimInactive: true,
          callout: { targetNodeId: 'n-lb', text: '接続固定がスケールの足かせ' },
        },
      },
      {
        beatId: 'beat-02',
        chapterId: 'ch-02',
        speaker: 'kai',
        spokenText:
          'そこで導入されたStreamable HTTPでは、通信を単一の /mcp へのPOSTに統合しました。クライアントはAcceptヘッダにJSONとevent-streamの両方を並べ、サーバーは即答ならJSON、進捗通知が必要ならそのPOST専用のSSEで返します。',
        subtitleText: 'Streamable HTTPの基本：単一POSTに対し application/json かリクエスト専用 SSE を選択返却',
        sceneId: 'sc-spec-spotlight',
        visual: {
          sceneType: 'source_spotlight',
          activeRegionId: 'reg-accept',
          annotationText: '一次仕様：Accept に application/json と text/event-stream の両指定が必須',
        },
      },
      {
        beatId: 'beat-03',
        chapterId: 'ch-02',
        speaker: 'kai',
        spokenText:
          'さらに重要なのが2026年7月28日版の改訂です。画面右側の整理にある通り、待ち受け用のGETストリームと Mcp-Session-Id によるプロトコル層のセッションが削除され、純粋なWeb APIに近い形へ振り切りました。',
        subtitleText: '2026-07-28版の転換：待受GETストリームと Mcp-Session-Id を廃止し、リクエスト完結型へ移行',
        sceneId: 'sc-spec-spotlight',
        visual: {
          sceneType: 'source_spotlight',
          activeRegionId: 'reg-2026-diff',
          annotationText: '2026-07-28改訂：常駐プロセス前提のセッションIDとLast-Event-ID再開を仕様から除去',
        },
      },
      {
        beatId: 'beat-04',
        chapterId: 'ch-02',
        speaker: 'mio',
        spokenText:
          '待受GETもセッションも消えたら、サーバー側からユーザーに追加確認を求めるリクエストはどうやって返すんですか？',
        subtitleText: '疑問：常駐SSE無しでサーバー起点の入力要求や旧クライアント判別をどう処理するのか',
        sceneId: 'sc-wire-trace',
        visual: {
          sceneType: 'trace_log',
          visibleEntryIds: ['tr-legacy-get', 'tr-discover', 'tr-mrtr', 'tr-resubmit'],
          activeEntryId: 'tr-mrtr',
          highlightTokens: ['405 Method Not Allowed', '2026-07-28', 'InputRequiredResult'],
        },
      },
      {
        beatId: 'beat-05',
        chapterId: 'ch-03',
        speaker: 'kai',
        spokenText:
          'まず従来の2025年版コードを見てください。GETでのSSE待受と、Mcp-Session-IdをKVから引いて失効時に404を返すセッション管理をサーバー側で抱えていました。',
        subtitleText: '2025-11-25版の実装：GET SSE待受と Mcp-Session-Id のKV照合・404失効制御が必要',
        sceneId: 'sc-code-evolution',
        visual: {
          sceneType: 'code_morph',
          snapshotId: 'snap-2025',
          focusLineRanges: [[2, 9]],
          inspectorNote: {
            heading: '2025年版の運用負荷',
            points: [
              '複数レプリカ間でセッションストア共有が必須',
              'Last-Event-ID再開用にイベント履歴保持も発生',
            ],
          },
        },
      },
      {
        beatId: 'beat-06',
        chapterId: 'ch-03',
        speaker: 'kai',
        spokenText:
          'これが2026年版へ変形するとこうなります。GETには405を返し、入力要求は InputRequiredResult として通常のレスポンスで返却します。これがMRTRで、クライアント側が回答を添えて再POSTするため接続を保持しません。',
        subtitleText: '2026-07-28版の実装：GETは405返却、入力待ちは MRTR (InputRequiredResult) で接続を解放',
        sceneId: 'sc-code-evolution',
        visual: {
          sceneType: 'code_morph',
          snapshotId: 'snap-2026',
          focusLineRanges: [
            [2, 3],
            [7, 13],
          ],
          inspectorNote: {
            heading: 'CodeMorph 差分ポイント',
            points: [
              'Mcp-Session-Id 照合が消え完全ステートレス化',
              'MRTRにより人間の承認待ち中もコネクション占有ゼロ',
              'SSE応答ストリーム切断＝明確なキャンセルシグナル',
            ],
          },
        },
      },
      {
        beatId: 'beat-07',
        chapterId: 'ch-04',
        speaker: 'mio',
        spokenText:
          'どのWorkerレプリカにPOSTが飛んでも同じように捌けるから、ローリングデプロイも一気に楽になりますね。最後に3世代の判断基準を整理しておきましょう。',
        subtitleText: 'まとめ：新規構築は2026ステートレスPOSTを標準とし、連続状態が必要なツールのみ明示ハンドルで設計',
        sceneId: 'sc-version-matrix',
        visual: {
          sceneType: 'tradeoff_matrix',
          visibleRowIds: ['r-ep', 'r-sess', 'r-rev', 'r-cancel'],
          activeRowId: 'r-sess',
          activeOptionIndex: 2,
          showDecisionRule: true,
        },
      },
    ],
  };
}
