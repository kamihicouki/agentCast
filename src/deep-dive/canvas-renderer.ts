import { ArrayBufferTarget, Muxer } from 'mp4-muxer';
import type { PodcastEpisode } from '../shared/types';
import { db } from '../storage/db';
import {
  findBeatIndexAtFrame,
  formatMmSsFromFrames,
  hydrateSceneScriptTiming,
  type ArchFlowScene,
  type BeatVisualState,
  type CodeMorphScene,
  type DeepDiveThemeMode,
  type SceneScript,
  type SourceSpotlightScene,
  type TradeoffMatrixScene,
  type TraceLogScene,
} from './scene-script';

interface Palette {
  bg: string;
  surface: string;
  elevated: string;
  codeBg: string;
  border: string;
  borderSubtle: string;
  fg: string;
  fgSecondary: string;
  fgMuted: string;
  accent: string;
  accentSoft: string;
  accentText: string;
  diffAddBg: string;
  diffAddFg: string;
  errFg: string;
  mask: string;
}

const DARK_PALETTE: Palette = {
  bg: '#221F1A',
  surface: '#2B2721',
  elevated: '#343029',
  codeBg: '#1B1915',
  border: '#474036',
  borderSubtle: '#353028',
  fg: '#F2EFE9',
  fgSecondary: '#BFB6A8',
  fgMuted: '#857C6F',
  accent: '#E8501E',
  accentSoft: 'rgba(232, 80, 30, 0.16)',
  accentText: '#F2EFE9',
  diffAddBg: 'rgba(108, 160, 119, 0.18)',
  diffAddFg: '#9BC4A3',
  errFg: '#D95846',
  mask: 'rgba(24, 22, 19, 0.60)',
};

const PAPER_PALETTE: Palette = {
  bg: '#F2EFE9',
  surface: '#E9E5DC',
  elevated: '#DED9CE',
  codeBg: '#E5E0D5',
  border: '#BDBAB2',
  borderSubtle: '#CFCBC2',
  fg: '#221F1A',
  fgSecondary: '#54514B',
  fgMuted: '#78746C',
  accent: '#E8501E',
  accentSoft: 'rgba(232, 80, 30, 0.13)',
  accentText: '#F2EFE9',
  diffAddBg: 'rgba(70, 112, 79, 0.14)',
  diffAddFg: '#3B6143',
  errFg: '#C13A27',
  mask: 'rgba(34, 31, 26, 0.48)',
};

const SANS_STACK =
  '"Neue Haas Grotesk", "Helvetica Now Text", Helvetica, Inter, "Hiragino Sans", "Hiragino Kaku Gothic ProN", "Noto Sans JP", sans-serif';
const MONO_STACK =
  'ui-monospace, "SF Mono", SFMono-Regular, "JetBrains Mono", Menlo, Consolas, monospace';

function roundRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): void {
  const rad = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.lineTo(x + w - rad, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rad);
  ctx.lineTo(x + w, y + h - rad);
  ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
  ctx.lineTo(x + rad, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - rad);
  ctx.lineTo(x, y + rad);
  ctx.quadraticCurveTo(x, y, x + rad, y);
  ctx.closePath();
}

function fillStrokeRoundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
  fill?: string,
  stroke?: string,
  lineWidth = 1.5
): void {
  roundRectPath(ctx, x, y, w, h, r);
  if (fill) {
    ctx.fillStyle = fill;
    ctx.fill();
  }
  if (stroke) {
    ctx.strokeStyle = stroke;
    ctx.lineWidth = lineWidth;
    ctx.stroke();
  }
}

function wrapTextLines(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  maxLines = 2
): string[] {
  const chars = Array.from((text || '').trim());
  if (chars.length === 0) return [''];
  const lines: string[] = [];
  let current = '';

  for (let i = 0; i < chars.length; i++) {
    const next = current + chars[i];
    if (ctx.measureText(next).width > maxWidth && current.length > 0) {
      if (lines.length + 1 >= maxLines) {
        lines.push(`${current.slice(0, Math.max(1, current.length - 1))}…`);
        return lines;
      }
      lines.push(current);
      current = chars[i];
    } else {
      current = next;
    }
  }
  if (current) lines.push(current);
  return lines.slice(0, maxLines);
}

function truncateTextToWidth(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number
): string {
  if (ctx.measureText(text).width <= maxWidth) return text;
  let out = '';
  for (const ch of Array.from(text)) {
    if (ctx.measureText(`${out}${ch}…`).width > maxWidth) break;
    out += ch;
  }
  return `${out}…`;
}

function cubicPoint(
  p0: number,
  p1: number,
  p2: number,
  p3: number,
  t: number
): number {
  const mt = 1 - t;
  return (
    mt * mt * mt * p0 +
    3 * mt * mt * t * p1 +
    3 * mt * t * t * p2 +
    t * t * t * p3
  );
}

function drawSceneHeader(
  ctx: CanvasRenderingContext2D,
  pal: Palette,
  title: string,
  tag: string
): void {
  ctx.font = `500 29px ${SANS_STACK}`;
  ctx.fillStyle = pal.fg;
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  ctx.fillText(truncateTextToWidth(ctx, title, 1260), 56, 114);

  ctx.font = `400 15px ${MONO_STACK}`;
  ctx.fillStyle = pal.fgMuted;
  ctx.textAlign = 'right';
  ctx.fillText(tag, 1864, 114);
  ctx.textAlign = 'left';
}

function drawArchFlow(
  ctx: CanvasRenderingContext2D,
  pal: Palette,
  scene: ArchFlowScene,
  visual: Extract<BeatVisualState, { sceneType: 'arch_flow' }>,
  frame: number
): void {
  drawSceneHeader(ctx, pal, scene.title, '01 · arch_flow // auto-layout graph');

  const boxX = 56;
  const boxY = 150;
  const boxW = 1808;
  const boxH = 766;
  fillStrokeRoundRect(ctx, boxX, boxY, boxW, boxH, 4, pal.surface, pal.border, 1.5);

  const hasExplicitZones = Boolean(scene.zones && scene.zones.length > 0);
  const zones = hasExplicitZones
    ? scene.zones!
    : scene.nodes.length > 4
      ? [
          { zoneId: '_default_0', label: '' },
          { zoneId: '_default_1', label: '' },
        ]
      : [{ zoneId: '_default_0', label: '' }];
  const zoneBuckets = new Map<string, ArchFlowScene['nodes']>();
  zones.forEach((z) => zoneBuckets.set(z.zoneId, []));
  scene.nodes.forEach((n, idx) => {
    if (hasExplicitZones) {
      const key = n.zoneId && zoneBuckets.has(n.zoneId) ? n.zoneId : zones[0].zoneId;
      zoneBuckets.get(key)!.push(n);
    } else if (zones.length === 2) {
      const half = Math.ceil(scene.nodes.length / 2);
      const key = idx < half ? '_default_0' : '_default_1';
      zoneBuckets.get(key)!.push(n);
    } else {
      zoneBuckets.get('_default_0')!.push(n);
    }
  });

  const maxBucketLen = Math.max(
    1,
    ...Array.from(zoneBuckets.values()).map((bucket) => bucket.length)
  );
  const colW = boxW / zones.length;
  const nodeW = Math.min(316, colW - 72);
  const availColH = boxH - 104;
  const nodeH = Math.min(
    112,
    Math.max(58, Math.floor((availColH - Math.max(0, maxBucketLen - 1) * 14) / maxBucketLen))
  );
  const nodePos = new Map<string, { cx: number; cy: number; x: number; y: number }>();

  zones.forEach((z, ci) => {
    if (ci > 0 && hasExplicitZones) {
      const divX = Math.round(boxX + ci * colW);
      ctx.save();
      ctx.strokeStyle = pal.border;
      ctx.lineWidth = 1.5;
      ctx.setLineDash([6, 8]);
      ctx.beginPath();
      ctx.moveTo(divX, boxY + 28);
      ctx.lineTo(divX, boxY + boxH - 28);
      ctx.stroke();
      ctx.restore();
    }
    if (z.label) {
      ctx.font = `400 17px ${MONO_STACK}`;
      ctx.fillStyle = pal.fgMuted;
      ctx.fillText(z.label.toLowerCase(), boxX + ci * colW + 30, boxY + 42);
    }

    const group = zoneBuckets.get(z.zoneId) || [];
    const cx = boxX + ci * colW + colW / 2;
    const minSpacing = nodeH + 14;
    const spacingY =
      group.length <= 1
        ? 0
        : Math.max(minSpacing, Math.min(208, (availColH - nodeH) / (group.length - 1)));
    const totalH = (group.length - 1) * spacingY;
    const topBias = z.label ? 18 : 0;
    const startY = boxY + boxH / 2 - totalH / 2 + topBias;
    group.forEach((n, ni) => {
      const cy = startY + ni * spacingY;
      nodePos.set(n.nodeId, { cx, cy, x: cx - nodeW / 2, y: cy - nodeH / 2 });
    });
  });

  const activeNodes = new Set(visual.activeNodeIds || []);
  const activeEdges = new Set(visual.activeEdgeIds || []);
  const dim = visual.dimInactive !== false && (activeNodes.size > 0 || activeEdges.size > 0);

  // Edges
  scene.edges.forEach((e) => {
    const p1 = nodePos.get(e.from);
    const p2 = nodePos.get(e.to);
    if (!p1 || !p2) return;

    const isAct = activeEdges.has(e.edgeId);
    ctx.save();
    ctx.globalAlpha = isAct ? 1 : dim ? 0.28 : 0.78;
    ctx.strokeStyle = isAct ? pal.accent : pal.fgMuted;
    ctx.lineWidth = isAct ? 3 : 2;
    if (e.style === 'dashed') ctx.setLineDash([7, 7]);

    let x0 = p1.x + nodeW;
    let y0 = p1.cy;
    let cx1 = x0 + 60;
    let cy1 = y0;
    let cx2 = p2.x - 60;
    let cy2 = p2.cy;
    let x3 = p2.x - 4;
    let y3 = p2.cy;

    if (Math.abs(p1.cx - p2.cx) < 4) {
      const dy = Math.abs(p2.cy - p1.cy);
      if (dy <= 228) {
        const down = p2.cy >= p1.cy;
        x0 = p1.cx;
        y0 = down ? p1.y + nodeH : p1.y;
        x3 = p2.cx;
        y3 = down ? p2.y - 4 : p2.y + nodeH + 4;
        cx1 = x0;
        cy1 = (y0 + y3) / 2;
        cx2 = x3;
        cy2 = cy1;
      } else {
        x0 = p1.x + nodeW;
        y0 = p1.cy;
        x3 = p2.x + nodeW + 4;
        y3 = p2.cy;
        cx1 = Math.min(boxX + boxW - 22, x0 + 96);
        cy1 = y0;
        cx2 = cx1;
        cy2 = y3;
      }
    } else {
      const forward = p1.cx < p2.cx;
      x0 = forward ? p1.x + nodeW : p1.x;
      y0 = p1.cy;
      x3 = forward ? p2.x - 4 : p2.x + nodeW + 4;
      y3 = p2.cy;
      const midX = (x0 + x3) / 2;
      cx1 = midX;
      cy1 = y0;
      cx2 = midX;
      cy2 = y3;
    }

    ctx.beginPath();
    ctx.moveTo(x0, y0);
    ctx.bezierCurveTo(cx1, cy1, cx2, cy2, x3, y3);
    ctx.stroke();
    ctx.setLineDash([]);

    // Arrowhead
    const ang = Math.atan2(y3 - cy2, x3 - cx2);
    ctx.beginPath();
    ctx.moveTo(x3, y3);
    ctx.lineTo(x3 - 10 * Math.cos(ang - 0.45), y3 - 10 * Math.sin(ang - 0.45));
    ctx.moveTo(x3, y3);
    ctx.lineTo(x3 - 10 * Math.cos(ang + 0.45), y3 - 10 * Math.sin(ang + 0.45));
    ctx.stroke();

    // Animated packet pulse on active edges
    if (isAct && visual.packetFlow) {
      for (const offset of [0, 0.5]) {
        const t = ((frame / 36 + offset) % 1 + 1) % 1;
        const px = cubicPoint(x0, cx1, cx2, x3, t);
        const py = cubicPoint(y0, cy1, cy2, y3, t);
        ctx.fillStyle = pal.accent;
        ctx.beginPath();
        ctx.arc(px, py, 6, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    if (e.protocolLabel) {
      ctx.font = `400 14px ${MONO_STACK}`;
      const label = e.protocolLabel;
      const pw = Math.max(120, ctx.measureText(label).width + 24);
      const lx = cubicPoint(x0, cx1, cx2, x3, 0.5);
      const ly = cubicPoint(y0, cy1, cy2, y3, 0.5) - 10;
      fillStrokeRoundRect(
        ctx,
        lx - pw / 2,
        ly - 14,
        pw,
        28,
        4,
        pal.bg,
        isAct ? pal.accent : pal.border,
        1
      );
      ctx.fillStyle = isAct ? pal.fg : pal.fgSecondary;
      ctx.textAlign = 'center';
      ctx.fillText(label, lx, ly);
      ctx.textAlign = 'left';
    }
    ctx.restore();
  });

  // Nodes
  scene.nodes.forEach((n) => {
    const pos = nodePos.get(n.nodeId);
    if (!pos) return;
    const isAct = activeNodes.has(n.nodeId);
    ctx.save();
    ctx.globalAlpha = isAct ? 1 : dim ? 0.34 : 1;
    const rx = n.kind === 'client' ? 24 : 4;
    fillStrokeRoundRect(
      ctx,
      pos.x,
      pos.y,
      nodeW,
      nodeH,
      rx,
      isAct ? pal.elevated : pal.bg,
      isAct ? pal.accent : pal.border,
      isAct ? 3 : 1.5
    );
    if (isAct) {
      ctx.fillStyle = pal.accent;
      ctx.beginPath();
      ctx.arc(pos.x + 20, pos.y + 22, 5, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.textAlign = 'center';
    ctx.font = `500 22px ${SANS_STACK}`;
    ctx.fillStyle = pal.fg;
    ctx.fillText(truncateTextToWidth(ctx, n.label, nodeW - 28), pos.cx, pos.cy - 12);
    if (n.sublabel) {
      ctx.font = `400 16px ${MONO_STACK}`;
      ctx.fillStyle = pal.fgSecondary;
      ctx.fillText(truncateTextToWidth(ctx, n.sublabel, nodeW - 28), pos.cx, pos.cy + 20);
    }
    ctx.textAlign = 'left';
    ctx.restore();
  });

  if (visual.callout && nodePos.has(visual.callout.targetNodeId)) {
    const tp = nodePos.get(visual.callout.targetNodeId)!;
    ctx.font = `500 18px ${SANS_STACK}`;
    const cw = Math.max(220, ctx.measureText(visual.callout.text).width + 36);
    const cx = Math.max(boxX + 16, Math.min(boxX + boxW - cw - 16, tp.cx - cw / 2));
    const cy = Math.min(boxY + boxH - 54, tp.y + nodeH + 16);
    fillStrokeRoundRect(ctx, cx, cy, cw, 40, 4, pal.accent);
    ctx.fillStyle = pal.accentText;
    ctx.textAlign = 'center';
    ctx.fillText(visual.callout.text, cx + cw / 2, cy + 20);
    ctx.textAlign = 'left';
  }
}

function drawCodeMorph(
  ctx: CanvasRenderingContext2D,
  pal: Palette,
  scene: CodeMorphScene,
  visual: Extract<BeatVisualState, { sceneType: 'code_morph' }>,
  prevSnapshotCode: string | null
): void {
  const headerTitle = scene.runtimeTag
    ? `${scene.filePath} — ${scene.runtimeTag}`
    : scene.filePath;
  drawSceneHeader(ctx, pal, headerTitle, '02 · code_morph // focus & snapshot diff');

  const hasInspector = Boolean(visual.inspectorNote);
  const codeW = hasInspector ? 1180 : 1808;
  const codeX = 56;
  const codeY = 150;
  const codeH = 766;

  fillStrokeRoundRect(ctx, codeX, codeY, codeW, codeH, 4, pal.codeBg, pal.border, 1.5);
  // Top window bar
  fillStrokeRoundRect(ctx, codeX, codeY, codeW, 52, 4, pal.surface, pal.border, 1);

  ctx.font = `500 17px ${MONO_STACK}`;
  ctx.fillStyle = pal.fgSecondary;
  ctx.fillText(scene.language.toLowerCase(), codeX + 20, codeY + 26);

  const activeSnap =
    scene.snapshots.find((s) => s.snapshotId === visual.snapshotId) || scene.snapshots[0];
  let tabRight = codeX + codeW - 18;
  for (let i = scene.snapshots.length - 1; i >= 0; i--) {
    const snap = scene.snapshots[i];
    const isCur = snap.snapshotId === activeSnap.snapshotId;
    ctx.font = `400 15px ${MONO_STACK}`;
    const tw = ctx.measureText(snap.tabLabel).width + 24;
    tabRight -= tw;
    fillStrokeRoundRect(
      ctx,
      tabRight,
      codeY + 11,
      tw,
      30,
      4,
      isCur ? pal.accentSoft : pal.bg,
      isCur ? pal.accent : pal.border,
      1
    );
    ctx.fillStyle = isCur ? pal.fg : pal.fgMuted;
    ctx.fillText(snap.tabLabel, tabRight + 12, codeY + 26);
    tabRight -= 10;
  }

  const prevSet = prevSnapshotCode
    ? new Set(
        prevSnapshotCode
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean)
      )
    : null;
  const ranges = visual.focusLineRanges || [];
  const hasFocus = ranges.length > 0;
  const isFocused = (ln: number) => ranges.some((r) => ln >= r[0] && ln <= r[1]);

  const lines = (activeSnap?.code || '').split(/\r?\n/).slice(0, 22);
  const lineH = 31;
  const startY = codeY + 78;

  lines.forEach((line, idx) => {
    const ln = idx + 1;
    const y = startY + idx * lineH;
    const focused = hasFocus && isFocused(ln);
    const dimmed = hasFocus && !focused;
    const isChanged = prevSet && line.trim().length > 0 && !prevSet.has(line.trim());

    if (focused) {
      ctx.fillStyle = pal.accentSoft;
      ctx.fillRect(codeX + 2, y - 14, codeW - 4, lineH);
      ctx.fillStyle = pal.accent;
      ctx.fillRect(codeX + 2, y - 14, 4, lineH);
    } else if (isChanged) {
      ctx.fillStyle = pal.diffAddBg;
      ctx.fillRect(codeX + 2, y - 14, codeW - 4, lineH);
    }

    ctx.save();
    ctx.globalAlpha = dimmed ? 0.28 : 1;
    ctx.font = `400 17px ${MONO_STACK}`;
    ctx.fillStyle = pal.fgMuted;
    ctx.textAlign = 'right';
    ctx.fillText(String(ln), codeX + 56, y);
    ctx.textAlign = 'left';

    ctx.font = `400 20px ${MONO_STACK}`;
    const cmtIdx = line.indexOf('//');
    const mainCode = cmtIdx >= 0 ? line.slice(0, cmtIdx) : line;
    const cmtCode = cmtIdx >= 0 ? line.slice(cmtIdx) : '';

    ctx.fillStyle = isChanged ? pal.diffAddFg : pal.fg;
    const maxCodeW = codeW - 88;
    const clippedMain = truncateTextToWidth(ctx, mainCode, maxCodeW);
    ctx.fillText(clippedMain, codeX + 74, y);

    if (cmtCode && ctx.measureText(mainCode).width < maxCodeW - 40) {
      const cmtX = codeX + 74 + ctx.measureText(mainCode).width;
      ctx.fillStyle = pal.fgMuted;
      ctx.fillText(truncateTextToWidth(ctx, cmtCode, codeX + codeW - 18 - cmtX), cmtX, y);
    }
    ctx.restore();
  });

  if (hasInspector && visual.inspectorNote) {
    const insX = codeX + codeW + 28;
    const insW = 1864 - insX;
    fillStrokeRoundRect(ctx, insX, codeY, insW, codeH, 4, pal.surface, pal.border, 1.5);

    ctx.font = `500 18px ${MONO_STACK}`;
    ctx.fillStyle = pal.accent;
    ctx.fillText(visual.inspectorNote.heading, insX + 26, codeY + 42);

    ctx.strokeStyle = pal.border;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(insX + 26, codeY + 66);
    ctx.lineTo(insX + insW - 26, codeY + 66);
    ctx.stroke();

    let curY = codeY + 106;
    ctx.font = `400 22px ${SANS_STACK}`;
    for (const pt of visual.inspectorNote.points.slice(0, 4)) {
      ctx.fillStyle = pal.accent;
      ctx.beginPath();
      ctx.arc(insX + 34, curY, 4.5, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = pal.fg;
      const wrapped = wrapTextLines(ctx, pt, insW - 76, 3);
      for (const wl of wrapped) {
        ctx.fillText(wl, insX + 52, curY);
        curY += 34;
      }
      curY += 18;
    }

    const footerBadge = prevSet ? 'snapshot diff highlighted' : activeSnap.tabLabel;
    fillStrokeRoundRect(ctx, insX + 26, codeY + codeH - 68, insW - 52, 42, 4, pal.bg, pal.border, 1);
    ctx.font = `400 15px ${MONO_STACK}`;
    ctx.fillStyle = pal.fgSecondary;
    ctx.fillText(truncateTextToWidth(ctx, footerBadge, insW - 76), insX + 40, codeY + codeH - 47);
  }
}

function drawSourceSpotlight(
  ctx: CanvasRenderingContext2D,
  pal: Palette,
  scene: SourceSpotlightScene,
  visual: Extract<BeatVisualState, { sceneType: 'source_spotlight' }>,
  script: SceneScript,
  forceQuoteFallback: boolean
): void {
  const srcRef = script.sources.find((s) => s.refId === scene.sourceRefId) || {
    refId: scene.sourceRefId,
    title: scene.sectionHeading,
    url: 'https://modelcontextprotocol.io/specification',
    kind: 'official_docs' as const,
    accessedDate: script.episodeMeta.recordedAt.slice(0, 10),
  };

  drawSceneHeader(ctx, pal, srcRef.title, '03 · source_spotlight // primary evidence');

  const boxX = 56;
  const boxY = 150;
  const boxW = 1808;
  const boxH = 766;
  fillStrokeRoundRect(ctx, boxX, boxY, boxW, boxH, 4, pal.surface, pal.border, 1.5);

  // Provenance header bar
  fillStrokeRoundRect(ctx, boxX, boxY, boxW, 54, 4, pal.elevated, pal.border, 1);
  const badgeLabel = srcRef.kind.replace(/_/g, ' ');
  ctx.font = `500 15px ${MONO_STACK}`;
  const bw = ctx.measureText(badgeLabel).width + 24;
  fillStrokeRoundRect(ctx, boxX + 20, boxY + 12, bw, 30, 4, pal.accent);
  ctx.fillStyle = pal.accentText;
  ctx.fillText(badgeLabel, boxX + 32, boxY + 27);

  ctx.font = `400 17px ${MONO_STACK}`;
  ctx.fillStyle = pal.fgSecondary;
  ctx.fillText(truncateTextToWidth(ctx, srcRef.url, 1180), boxX + 34 + bw, boxY + 27);

  ctx.textAlign = 'right';
  ctx.fillText(`verified: ${srcRef.accessedDate}`, boxX + boxW - 22, boxY + 27);
  ctx.textAlign = 'left';

  if (forceQuoteFallback) {
    const qX = boxX + 120;
    const qY = boxY + 130;
    const qW = boxW - 240;
    const qH = 480;
    fillStrokeRoundRect(ctx, qX, qY, qW, qH, 4, pal.bg, pal.border, 1.5);
    ctx.fillStyle = pal.accent;
    ctx.fillRect(qX, qY, 6, qH);

    ctx.font = `500 16px ${MONO_STACK}`;
    ctx.fillText('verbatim primary source quote (fallback mode)', qX + 36, qY + 46);

    ctx.font = `400 26px ${MONO_STACK}`;
    ctx.fillStyle = pal.fg;
    const qLines = wrapTextLines(ctx, `"${scene.verbatimQuote}"`, qW - 76, 6);
    qLines.forEach((ln, idx) => {
      ctx.fillText(ln, qX + 36, qY + 108 + idx * 44);
    });

    ctx.font = `400 18px ${MONO_STACK}`;
    ctx.fillStyle = pal.fgMuted;
    ctx.fillText(`section: ${scene.sectionHeading}`, qX + 36, qY + qH - 42);
  } else {
    const sheetX = boxX + 110;
    const sheetY = boxY + 92;
    const sheetW = boxW - 220;
    const sheetH = 556;
    fillStrokeRoundRect(ctx, sheetX, sheetY, sheetW, sheetH, 4, pal.bg, pal.border, 1.5);

    ctx.font = `400 16px ${MONO_STACK}`;
    ctx.fillStyle = pal.fgMuted;
    ctx.fillText(truncateTextToWidth(ctx, srcRef.url, sheetW - 72), sheetX + 36, sheetY + 38);

    ctx.font = `500 28px ${SANS_STACK}`;
    ctx.fillStyle = pal.fg;
    ctx.fillText(truncateTextToWidth(ctx, scene.sectionHeading, sheetW - 72), sheetX + 36, sheetY + 80);

    ctx.strokeStyle = pal.border;
    ctx.beginPath();
    ctx.moveTo(sheetX + 36, sheetY + 110);
    ctx.lineTo(sheetX + sheetW - 36, sheetY + 110);
    ctx.stroke();

    const cards =
      scene.highlights && scene.highlights.length >= 2
        ? scene.highlights.slice(0, 2)
        : [scene.verbatimQuote, visual.annotationText || scene.sectionHeading];

    const colW = (sheetW - 96) / 2;
    cards.forEach((cardText, ci) => {
      const cx = sheetX + 36 + ci * (colW + 24);
      const cy = sheetY + 142;
      const ch = 368;
      fillStrokeRoundRect(ctx, cx, cy, colW, ch, 4, pal.surface, pal.borderSubtle, 1);
      ctx.font = `500 17px ${MONO_STACK}`;
      ctx.fillStyle = pal.fgSecondary;
      ctx.fillText(`clause 0${ci + 1}`, cx + 24, cy + 36);

      ctx.font = `400 22px ${SANS_STACK}`;
      ctx.fillStyle = pal.fg;
      const lines = wrapTextLines(ctx, cardText, colW - 48, 7);
      lines.forEach((ln, li) => {
        ctx.fillText(ln, cx + 24, cy + 84 + li * 36);
      });
    });

    const activeRegion = visual.activeRegionId
      ? (scene.regions || []).find((r) => r.regionId === visual.activeRegionId)
      : null;

    if (activeRegion) {
      const rx = sheetX + (activeRegion.xPct / 100) * sheetW;
      const ry = sheetY + (activeRegion.yPct / 100) * sheetH;
      const rw = (activeRegion.wPct / 100) * sheetW;
      const rh = (activeRegion.hPct / 100) * sheetH;

      // Dim outside spotlight region
      ctx.fillStyle = pal.mask;
      ctx.fillRect(sheetX, sheetY, sheetW, Math.max(0, ry - sheetY));
      ctx.fillRect(sheetX, ry + rh, sheetW, Math.max(0, sheetY + sheetH - (ry + rh)));
      ctx.fillRect(sheetX, ry, Math.max(0, rx - sheetX), rh);
      ctx.fillRect(rx + rw, ry, Math.max(0, sheetX + sheetW - (rx + rw)), rh);

      fillStrokeRoundRect(ctx, rx, ry, rw, rh, 4, undefined, pal.accent, 3);
      if (activeRegion.label) {
        ctx.font = `500 15px ${MONO_STACK}`;
        const lw = ctx.measureText(activeRegion.label).width + 24;
        fillStrokeRoundRect(ctx, rx, Math.max(sheetY + 6, ry - 32), lw, 30, 3, pal.accent);
        ctx.fillStyle = pal.accentText;
        ctx.fillText(activeRegion.label, rx + 12, Math.max(sheetY + 21, ry - 17));
      }
    }
  }

  // Bottom annotation bar
  fillStrokeRoundRect(ctx, boxX, boxY + boxH - 56, boxW, 56, 4, pal.elevated, pal.border, 1);
  ctx.font = `500 17px ${MONO_STACK}`;
  ctx.fillStyle = pal.accent;
  ctx.fillText('note //', boxX + 22, boxY + boxH - 28);
  ctx.font = `400 20px ${SANS_STACK}`;
  ctx.fillStyle = pal.fg;
  ctx.fillText(
    truncateTextToWidth(ctx, visual.annotationText || scene.verbatimQuote, boxW - 130),
    boxX + 110,
    boxY + boxH - 28
  );
}

function drawTradeoffMatrix(
  ctx: CanvasRenderingContext2D,
  pal: Palette,
  scene: TradeoffMatrixScene,
  visual: Extract<BeatVisualState, { sceneType: 'tradeoff_matrix' }>
): void {
  drawSceneHeader(ctx, pal, scene.title, '04 · tradeoff_matrix // progressive disclosure');

  const tableX = 56;
  const tableY = 150;
  const tableW = 1808;
  const critW = 290;
  const cols = scene.optionHeaders.length;
  const optW = (tableW - critW) / Math.max(1, cols);
  const headerH = 66;

  // Header
  fillStrokeRoundRect(ctx, tableX, tableY, tableW, headerH, 4, pal.elevated, pal.border, 1.5);
  ctx.font = `500 19px ${MONO_STACK}`;
  ctx.fillStyle = pal.fgSecondary;
  ctx.fillText('比較評価軸', tableX + 22, tableY + headerH / 2);

  scene.optionHeaders.forEach((hdr, ci) => {
    const cx = tableX + critW + ci * optW;
    ctx.strokeStyle = pal.borderSubtle;
    ctx.beginPath();
    ctx.moveTo(cx, tableY);
    ctx.lineTo(cx, tableY + headerH);
    ctx.stroke();

    const isColFocus = visual.activeOptionIndex === ci;
    ctx.fillStyle = isColFocus ? pal.accent : pal.fgSecondary;
    ctx.fillText(truncateTextToWidth(ctx, hdr, optW - 36), cx + 22, tableY + headerH / 2);
    if (isColFocus) {
      ctx.fillStyle = pal.accent;
      ctx.fillRect(cx, tableY + headerH - 3, optW, 3);
    }
  });

  const visibleSet = new Set(visual.visibleRowIds || []);
  const visibleRows = scene.rows.filter((r) => visibleSet.has(r.rowId));
  const rowH = Math.min(118, Math.floor(540 / Math.max(1, scene.rows.length)));

  visibleRows.forEach((row, ri) => {
    const ry = tableY + headerH + ri * rowH;
    const isRowAct = visual.activeRowId === row.rowId;
    fillStrokeRoundRect(
      ctx,
      tableX,
      ry,
      tableW,
      rowH,
      0,
      isRowAct ? pal.accentSoft : pal.surface,
      pal.borderSubtle,
      1
    );

    ctx.font = `500 20px ${SANS_STACK}`;
    ctx.fillStyle = pal.fgSecondary;
    ctx.fillText(truncateTextToWidth(ctx, row.criterion, critW - 34), tableX + 22, ry + rowH / 2);

    row.cells.forEach((cell, ci) => {
      const cx = tableX + critW + ci * optW;
      ctx.strokeStyle = pal.borderSubtle;
      ctx.beginPath();
      ctx.moveTo(cx, ry);
      ctx.lineTo(cx, ry + rowH);
      ctx.stroke();

      let textX = cx + 22;
      if (cell.emphasis === 'advantage') {
        ctx.fillStyle = pal.accent;
        ctx.beginPath();
        ctx.arc(textX + 6, ry + rowH / 2, 5.5, 0, Math.PI * 2);
        ctx.fill();
        textX += 22;
      } else if (cell.emphasis === 'caution') {
        fillStrokeRoundRect(ctx, textX, ry + rowH / 2 - 13, 46, 26, 3, undefined, pal.fgMuted, 1);
        ctx.font = `400 14px ${MONO_STACK}`;
        ctx.fillStyle = pal.fgMuted;
        ctx.fillText('注意', textX + 9, ry + rowH / 2);
        textX += 56;
      }

      ctx.font = `400 21px ${SANS_STACK}`;
      ctx.fillStyle = pal.fg;
      ctx.fillText(
        truncateTextToWidth(ctx, cell.text, cx + optW - 18 - textX),
        textX,
        ry + rowH / 2
      );
    });
  });

  if (visual.showDecisionRule) {
    const banY = 824;
    const banH = 92;
    fillStrokeRoundRect(ctx, tableX, banY, tableW, banH, 4, pal.elevated, pal.accent, 1.5);
    ctx.fillStyle = pal.accent;
    ctx.fillRect(tableX, banY, 6, banH);

    ctx.font = `500 17px ${MONO_STACK}`;
    ctx.fillText('decision rule', tableX + 26, banY + banH / 2);

    ctx.font = `500 22px ${SANS_STACK}`;
    ctx.fillStyle = pal.fg;
    const ruleLines = wrapTextLines(ctx, scene.decisionRule, tableW - 220, 2);
    if (ruleLines.length === 1) {
      ctx.fillText(ruleLines[0], tableX + 190, banY + banH / 2);
    } else {
      ctx.fillText(ruleLines[0], tableX + 190, banY + 31);
      ctx.fillText(ruleLines[1], tableX + 190, banY + 63);
    }
  }
}

function drawTraceLog(
  ctx: CanvasRenderingContext2D,
  pal: Palette,
  scene: TraceLogScene,
  visual: Extract<BeatVisualState, { sceneType: 'trace_log' }>
): void {
  drawSceneHeader(ctx, pal, scene.title, '05 · trace_log // wire & execution timeline');

  const boxX = 56;
  const boxY = 150;
  const boxW = 1808;
  const boxH = 766;
  fillStrokeRoundRect(ctx, boxX, boxY, boxW, boxH, 4, pal.codeBg, pal.border, 1.5);
  fillStrokeRoundRect(ctx, boxX, boxY, boxW, 54, 4, pal.surface, pal.border, 1);

  const actorsLabel = scene.actors
    ? `${scene.actors[0]}  <->  ${scene.actors[1]}`
    : 'execution stream';
  ctx.font = `400 17px ${MONO_STACK}`;
  ctx.fillStyle = pal.fgSecondary;
  ctx.fillText(actorsLabel, boxX + 22, boxY + 27);

  const provText = `provenance: ${scene.provenance.toLowerCase()}`;
  const pw = ctx.measureText(provText).width + 26;
  fillStrokeRoundRect(
    ctx,
    boxX + boxW - pw - 20,
    boxY + 12,
    pw,
    30,
    4,
    pal.bg,
    scene.provenance === 'CAPTURED' ? pal.diffAddFg : pal.border,
    1
  );
  ctx.fillStyle = scene.provenance === 'CAPTURED' ? pal.diffAddFg : pal.fgSecondary;
  ctx.fillText(provText, boxX + boxW - pw - 7, boxY + 27);

  const visibleSet = new Set(visual.visibleEntryIds || []);
  const entries = scene.entries.filter((e) => visibleSet.has(e.entryId)).slice(0, 6);
  const tokens = (visual.highlightTokens || []).filter(Boolean);

  let curY = boxY + 76;
  const rowGap = 14;
  const rowH = Math.min(126, Math.floor((boxH - 96 - rowGap * Math.max(0, entries.length - 1)) / Math.max(1, entries.length)));

  entries.forEach((entry) => {
    const isAct = visual.activeEntryId === entry.entryId;
    ctx.save();
    ctx.globalAlpha = isAct ? 1 : 0.66;
    fillStrokeRoundRect(
      ctx,
      boxX + 24,
      curY,
      boxW - 48,
      rowH,
      4,
      isAct ? pal.elevated : pal.surface,
      isAct ? pal.accent : pal.borderSubtle,
      isAct ? 2 : 1
    );

    ctx.font = `400 18px ${MONO_STACK}`;
    ctx.fillStyle = pal.fgMuted;
    ctx.fillText(entry.timestampLabel || '', boxX + 44, curY + 34);

    const dir = (entry.direction || 'info').toLowerCase();
    const dirStroke =
      dir === 'err' ? pal.errFg : dir === 'res' ? pal.diffAddFg : pal.border;
    fillStrokeRoundRect(ctx, boxX + 156, curY + 18, 86, 30, 3, pal.bg, dirStroke, 1);
    ctx.fillStyle = dir === 'err' ? pal.errFg : dir === 'res' ? pal.diffAddFg : pal.fg;
    ctx.textAlign = 'center';
    ctx.fillText(dir, boxX + 199, curY + 33);
    ctx.textAlign = 'left';

    // Headline with optional token highlight underline
    ctx.font = `500 20px ${MONO_STACK}`;
    ctx.fillStyle = pal.fg;
    const headStr = truncateTextToWidth(ctx, entry.headline, boxW - 310);
    ctx.fillText(headStr, boxX + 266, curY + 33);

    tokens.forEach((tok) => {
      const pos = headStr.indexOf(tok);
      if (pos >= 0) {
        const preW = ctx.measureText(headStr.slice(0, pos)).width;
        const tokW = ctx.measureText(tok).width;
        ctx.fillStyle = pal.accent;
        ctx.fillRect(boxX + 266 + preW, curY + 46, tokW, 3);
      }
    });

    if (entry.payload && rowH >= 86) {
      ctx.font = `400 18px ${MONO_STACK}`;
      ctx.fillStyle = pal.fgSecondary;
      const payStr = truncateTextToWidth(ctx, entry.payload, boxW - 310);
      ctx.fillText(payStr, boxX + 266, curY + 76);

      tokens.forEach((tok) => {
        const pos = payStr.indexOf(tok);
        if (pos >= 0) {
          const preW = ctx.measureText(payStr.slice(0, pos)).width;
          const tokW = ctx.measureText(tok).width;
          ctx.fillStyle = pal.accent;
          ctx.fillRect(boxX + 266 + preW, curY + 89, tokW, 3);
        }
      });
    }

    ctx.restore();
    curY += rowH + rowGap;
  });
}

export interface DrawDeepDiveOptions {
  width?: number;
  height?: number;
  theme?: DeepDiveThemeMode;
  forceQuoteFallback?: boolean;
  totalFrames?: number;
}

/**
 * Renders an exact 16:9 frame of SceneScript onto any 2D Canvas context.
 * Used identically for live interactive studio preview, PNG thumbnail export, and WebCodecs MP4 encoding.
 */
export function drawDeepDiveFrame(
  ctx: CanvasRenderingContext2D,
  script: SceneScript,
  frame: number,
  options: DrawDeepDiveOptions = {}
): void {
  const outW = options.width || ctx.canvas.width || 1280;
  const outH = options.height || ctx.canvas.height || 720;
  const theme = options.theme || script.episodeMeta.theme || 'dark_chassis';
  const pal = theme === 'paper_light' ? PAPER_PALETTE : DARK_PALETTE;
  const fps = script.episodeMeta.fps || 30;

  const lastBeat = script.beats[script.beats.length - 1];
  const totalFrames =
    options.totalFrames || lastBeat?.timing?.endFrame || Math.max(1, script.beats.length * 150);
  const clampedFrame = Math.max(0, Math.min(totalFrames - 1, frame));
  const beatIdx = findBeatIndexAtFrame(script.beats, clampedFrame);
  const beat = script.beats[beatIdx] || script.beats[0];

  const chapterIdx = Math.max(
    0,
    script.chapters.findIndex((c) => c.chapterId === beat.chapterId)
  );
  const chapter = script.chapters[chapterIdx] || script.chapters[0];
  const scene = script.scenes.find((s) => s.sceneId === beat.sceneId);

  ctx.save();
  ctx.scale(outW / 1920, outH / 1080);

  // Chassis background
  ctx.fillStyle = pal.bg;
  ctx.fillRect(0, 0, 1920, 1080);

  // 1. Top Telemetry Bar (0..68)
  ctx.strokeStyle = pal.border;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(0, 68);
  ctx.lineTo(1920, 68);
  ctx.stroke();

  fillStrokeRoundRect(ctx, 56, 16, 52, 36, 4, pal.accentSoft, pal.accent, 1.5);
  ctx.font = `500 18px ${MONO_STACK}`;
  ctx.fillStyle = pal.accent;
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'center';
  ctx.fillText(chapter?.indexLabel || '01', 82, 34);

  ctx.textAlign = 'left';
  ctx.font = `500 21px ${SANS_STACK}`;
  ctx.fillStyle = pal.fg;
  ctx.fillText(truncateTextToWidth(ctx, chapter?.title || '', 900), 124, 34);

  // Chapter pips on top-right
  const pipW = 26;
  const pipGap = 8;
  const pipsTotalW = script.chapters.length * pipW + Math.max(0, script.chapters.length - 1) * pipGap;
  const pipsStartX = 1864 - pipsTotalW;
  script.chapters.forEach((_, idx) => {
    const px = pipsStartX + idx * (pipW + pipGap);
    const col = idx === chapterIdx ? pal.accent : idx < chapterIdx ? pal.fgMuted : pal.border;
    fillStrokeRoundRect(ctx, px, 31, pipW, 6, 2, col);
  });

  // Keyword pill
  ctx.font = `400 17px ${MONO_STACK}`;
  const kwText = truncateTextToWidth(ctx, script.episodeMeta.keyword, 540);
  const kwW = ctx.measureText(kwText).width + 28;
  const kwX = pipsStartX - 24 - kwW;
  fillStrokeRoundRect(ctx, kwX, 16, kwW, 36, 4, pal.surface, pal.border, 1);
  ctx.fillStyle = pal.fgSecondary;
  ctx.fillText(kwText, kwX + 14, 34);

  // 2. Main Stage (68..952)
  if (scene && scene.type === 'arch_flow' && beat.visual.sceneType === 'arch_flow') {
    drawArchFlow(ctx, pal, scene, beat.visual, clampedFrame);
  } else if (scene && scene.type === 'code_morph' && beat.visual.sceneType === 'code_morph') {
    let prevSnapCode: string | null = null;
    if (beatIdx > 0) {
      const prevBeat = script.beats[beatIdx - 1];
      if (
        prevBeat.sceneId === scene.sceneId &&
        prevBeat.visual.sceneType === 'code_morph' &&
        prevBeat.visual.snapshotId !== beat.visual.snapshotId
      ) {
        const prevSnap = scene.snapshots.find(
          (s) =>
            prevBeat.visual.sceneType === 'code_morph' &&
            s.snapshotId === prevBeat.visual.snapshotId
        );
        prevSnapCode = prevSnap?.code || null;
      }
    }
    drawCodeMorph(ctx, pal, scene, beat.visual, prevSnapCode);
  } else if (
    scene &&
    scene.type === 'source_spotlight' &&
    beat.visual.sceneType === 'source_spotlight'
  ) {
    drawSourceSpotlight(
      ctx,
      pal,
      scene,
      beat.visual,
      script,
      Boolean(options.forceQuoteFallback)
    );
  } else if (
    scene &&
    scene.type === 'tradeoff_matrix' &&
    beat.visual.sceneType === 'tradeoff_matrix'
  ) {
    drawTradeoffMatrix(ctx, pal, scene, beat.visual);
  } else if (scene && scene.type === 'trace_log' && beat.visual.sceneType === 'trace_log') {
    drawTraceLog(ctx, pal, scene, beat.visual);
  }

  // 3. Bottom Speaker & Caption Strip (952..1080)
  ctx.fillStyle = pal.surface;
  ctx.fillRect(0, 952, 1920, 128);
  ctx.strokeStyle = pal.border;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(0, 952);
  ctx.lineTo(1920, 952);
  ctx.stroke();

  const speakers: Array<{ id: 'kai' | 'mio'; label: string; role: string; x: number }> = [
    { id: 'kai', label: 'kai', role: 'architect', x: 56 },
    { id: 'mio', label: 'mio', role: 'reviewer', x: 226 },
  ];

  speakers.forEach((sp) => {
    const active = beat.speaker === sp.id;
    ctx.save();
    ctx.globalAlpha = active ? 1 : 0.44;
    fillStrokeRoundRect(
      ctx,
      sp.x,
      978,
      156,
      72,
      4,
      active ? pal.elevated : pal.bg,
      active ? pal.accent : pal.border,
      active ? 2 : 1
    );
    ctx.fillStyle = active ? pal.accent : pal.fgMuted;
    ctx.beginPath();
    ctx.arc(sp.x + 22, 1014, 5.5, 0, Math.PI * 2);
    ctx.fill();

    ctx.font = `500 18px ${MONO_STACK}`;
    ctx.fillStyle = pal.fg;
    ctx.fillText(sp.label, sp.x + 40, 1003);
    ctx.font = `400 13px ${MONO_STACK}`;
    ctx.fillStyle = pal.fgMuted;
    ctx.fillText(sp.role, sp.x + 40, 1027);
    ctx.restore();
  });

  // Subtitle text (1..2 lines)
  ctx.font = `500 26px ${SANS_STACK}`;
  ctx.fillStyle = pal.fg;
  const subLines = wrapTextLines(ctx, beat.subtitleText, 1240, 2);
  if (subLines.length === 1) {
    ctx.fillText(subLines[0], 414, 1014);
  } else {
    ctx.fillText(subLines[0], 414, 996);
    ctx.fillText(subLines[1], 414, 1034);
  }

  // Timecode
  const tc = `${formatMmSsFromFrames(clampedFrame, fps)} / ${formatMmSsFromFrames(totalFrames, fps)}`;
  ctx.font = `400 19px ${MONO_STACK}`;
  ctx.fillStyle = pal.fgMuted;
  ctx.textAlign = 'right';
  ctx.fillText(tc, 1864, 1014);
  ctx.textAlign = 'left';

  // Bottom progress bar
  ctx.fillStyle = pal.borderSubtle;
  ctx.fillRect(0, 1076, 1920, 4);
  ctx.fillStyle = pal.accent;
  ctx.fillRect(0, 1076, Math.round((clampedFrame / Math.max(1, totalFrames)) * 1920), 4);

  ctx.restore();
}

export async function renderDeepDiveThumbnailPng(
  script: SceneScript,
  renderOptions?: { forceQuoteFallback?: boolean }
): Promise<{ blob: Blob; fileName: string }> {
  const hydrated = hydrateSceneScriptTiming(script);
  const preferredIdx = hydrated.script.beats.findIndex(
    (b) =>
      b.visual.sceneType === 'arch_flow' || b.visual.sceneType === 'tradeoff_matrix'
  );
  const beat = hydrated.script.beats[preferredIdx >= 0 ? preferredIdx : 0];
  const targetFrame = beat?.timing ? beat.timing.startFrame + 15 : 0;

  const canvas = document.createElement('canvas');
  canvas.width = 1280;
  canvas.height = 720;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Canvas 2D コンテキストを初期化できませんでした。');
  }

  drawDeepDiveFrame(ctx, hydrated.script, targetFrame, {
    width: 1280,
    height: 720,
    totalFrames: hydrated.totalFrames,
    forceQuoteFallback: renderOptions?.forceQuoteFallback,
  });

  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((b) => {
      if (b) resolve(b);
      else reject(new Error('Deep Dive サムネイル PNG の書き出しに失敗しました。'));
    }, 'image/png');
  });

  const safeName =
    script.episodeMeta.keyword.replace(/[\\/:*?"<>|\s]+/g, '-').slice(0, 42) || 'deep-dive';
  return {
    blob,
    fileName: `${safeName}-thumbnail.png`,
  };
}

/**
 * Multi-scene animated H.264 + AAC MP4 encoder for Deep Dive Video episodes.
 * Decodes each chapter audio blob individually and places it at its exact hydrated chapter start frame
 * so inter-chapter timestamps and partial-TTS fallback windows stay 100% aligned with video & YouTube chapters.
 */
export async function renderDeepDiveToMp4(
  episode: PodcastEpisode,
  rawScript: SceneScript,
  onProgress?: (msg: string) => void,
  renderOptions?: { forceQuoteFallback?: boolean }
): Promise<{ blob: Blob; fileName: string; durationSec: number }> {
  if (typeof VideoEncoder === 'undefined') {
    throw new Error('このブラウザ環境は WebCodecs (VideoEncoder) に未対応です。');
  }

  onProgress?.('チャプター音声を確認・タイムライン同期中...');
  const records = await db.chapterAudio
    .where('episodeId')
    .equals(episode.id)
    .sortBy('chapterIndex');

  let sampleRate = 24000;
  let numberOfChannels = 1;
  const chapterDurationsSec: Record<string, number> = {};
  const decodedChapters = new Map<number, AudioBuffer>();

  if (records.length > 0) {
    const audioCtx = new AudioContext();
    try {
      for (const rec of records) {
        const ch = rawScript.chapters[rec.chapterIndex];
        if (!ch || !rec.blob) continue;
        try {
          const copyBuf = (await rec.blob.arrayBuffer()).slice(0);
          const audioBuffer = await audioCtx.decodeAudioData(copyBuf);
          decodedChapters.set(rec.chapterIndex, audioBuffer);
          sampleRate = audioBuffer.sampleRate;
          numberOfChannels = Math.max(
            numberOfChannels,
            Math.min(2, audioBuffer.numberOfChannels)
          );
          if (audioBuffer.duration > 0) {
            chapterDurationsSec[ch.chapterId] = audioBuffer.duration;
          } else if (rec.durationSec > 0) {
            chapterDurationsSec[ch.chapterId] = rec.durationSec;
          }
        } catch {
          if (rec.durationSec > 0) {
            chapterDurationsSec[ch.chapterId] = rec.durationSec;
          }
        }
      }
    } finally {
      await audioCtx.close().catch(() => {});
    }
  }

  const hydrated = hydrateSceneScriptTiming(
    rawScript,
    Object.keys(chapterDurationsSec).length > 0 ? chapterDurationsSec : undefined
  );

  const scriptFpsForTimeline = hydrated.script.episodeMeta.fps || 30;
  const durationSec = Math.max(1, hydrated.totalFrames / scriptFpsForTimeline);
  const totalTimelineSamples = Math.max(sampleRate, Math.ceil(durationSec * sampleRate));
  const channelsData: Float32Array[] = Array.from(
    { length: numberOfChannels },
    () => new Float32Array(totalTimelineSamples)
  );

  if (decodedChapters.size > 0) {
    hydrated.script.chapters.forEach((ch, chapterIdx) => {
      const buf = decodedChapters.get(chapterIdx);
      if (!buf) return;
      const firstBeat = hydrated.script.beats.find((b) => b.chapterId === ch.chapterId);
      const startFrame = firstBeat?.timing?.startFrame ?? 0;
      const startSample = Math.max(
        0,
        Math.min(
          totalTimelineSamples,
          Math.round((startFrame / scriptFpsForTimeline) * sampleRate)
        )
      );
      const copyLen = Math.max(0, Math.min(buf.length, totalTimelineSamples - startSample));
      if (copyLen <= 0) return;
      for (let c = 0; c < numberOfChannels; c++) {
        const srcCh = buf.getChannelData(Math.min(c, buf.numberOfChannels - 1));
        channelsData[c].set(srcCh.subarray(0, copyLen), startSample);
      }
    });
  }

  const width = 1280;
  const height = 720;
  const encodeFps = 5; // Smooth animated packet flows & beat transitions while encoding 10m in ~4s!
  const scriptFps = hydrated.script.episodeMeta.fps || 30;

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('MP4 描画用 Canvas を作成できませんでした。');
  }

  // Negotiate supported video encoder (H.264 AVC preferred -> VP9 -> AV1 fallback for open-source Chromium)
  let videoCodec = 'avc1.42001f';
  let muxerVideoCodec: 'avc' | 'vp9' | 'av1' = 'avc';
  if (typeof VideoEncoder.isConfigSupported === 'function') {
    const candidateVideoCodecs: Array<{ encoderCodec: string; muxCodec: 'avc' | 'vp9' | 'av1' }> = [
      { encoderCodec: 'avc1.42001f', muxCodec: 'avc' },
      { encoderCodec: 'avc1.4d001f', muxCodec: 'avc' },
      { encoderCodec: 'avc1.64001f', muxCodec: 'avc' },
      { encoderCodec: 'avc1.42E01F', muxCodec: 'avc' },
      { encoderCodec: 'vp09.00.31.08', muxCodec: 'vp9' },
      { encoderCodec: 'vp09.00.10.08', muxCodec: 'vp9' },
      { encoderCodec: 'av01.0.04M.08', muxCodec: 'av1' },
    ];
    let matchedVideo: { encoderCodec: string; muxCodec: 'avc' | 'vp9' | 'av1' } | null = null;
    for (const cand of candidateVideoCodecs) {
      try {
        const sup = await VideoEncoder.isConfigSupported({
          codec: cand.encoderCodec,
          width,
          height,
          bitrate: 900_000,
          framerate: encodeFps,
        });
        if (sup?.supported) {
          matchedVideo = cand;
          break;
        }
      } catch {
        // Try next profile/codec
      }
    }
    if (!matchedVideo) {
      throw new Error('このブラウザ環境は対応する VideoEncoder (H.264 / VP9 / AV1) をサポートしていません。');
    }
    videoCodec = matchedVideo.encoderCodec;
    muxerVideoCodec = matchedVideo.muxCodec;
  }

  // Negotiate supported audio encoder (AAC at native rate -> AAC at 48kHz -> Opus at 48kHz -> video-only fallback)
  let muxerAudioCodec: 'aac' | 'opus' | null = null;
  let audioEncoderCodec = 'mp4a.40.2';
  let encodeSampleRate = sampleRate;

  if (typeof AudioEncoder !== 'undefined') {
    if (typeof AudioEncoder.isConfigSupported === 'function') {
      const audioCandidates: Array<{ encoderCodec: string; muxCodec: 'aac' | 'opus'; rate: number }> = [
        { encoderCodec: 'mp4a.40.2', muxCodec: 'aac', rate: sampleRate },
        ...(sampleRate !== 48000
          ? [{ encoderCodec: 'mp4a.40.2', muxCodec: 'aac' as const, rate: 48000 }]
          : []),
        ...(sampleRate !== 44100
          ? [{ encoderCodec: 'mp4a.40.2', muxCodec: 'aac' as const, rate: 44100 }]
          : []),
        { encoderCodec: 'opus', muxCodec: 'opus', rate: 48000 },
      ];
      for (const cand of audioCandidates) {
        try {
          const sup = await AudioEncoder.isConfigSupported({
            codec: cand.encoderCodec,
            numberOfChannels,
            sampleRate: cand.rate,
            bitrate: 96_000,
          });
          if (sup?.supported) {
            muxerAudioCodec = cand.muxCodec;
            audioEncoderCodec = cand.encoderCodec;
            encodeSampleRate = cand.rate;
            break;
          }
        } catch {
          // Try next audio codec/rate
        }
      }
    } else {
      muxerAudioCodec = 'aac';
    }
  }

  let effectiveChannelsData = channelsData;
  if (muxerAudioCodec && encodeSampleRate !== sampleRate) {
    const outSamples = Math.max(encodeSampleRate, Math.ceil(durationSec * encodeSampleRate));
    effectiveChannelsData = channelsData.map((src) => {
      const dst = new Float32Array(outSamples);
      if (decodedChapters.size === 0 || src.length === 0) return dst;
      const ratio = sampleRate / encodeSampleRate;
      const maxSrc = src.length - 1;
      for (let i = 0; i < outSamples; i++) {
        const pos = i * ratio;
        const idx = Math.min(maxSrc, Math.floor(pos));
        const nextIdx = Math.min(maxSrc, idx + 1);
        const frac = pos - idx;
        dst[i] = src[idx] * (1 - frac) + src[nextIdx] * frac;
      }
      return dst;
    });
  }

  const muxer = new Muxer({
    target: new ArrayBufferTarget(),
    video: {
      codec: muxerVideoCodec,
      width,
      height,
    },
    ...(muxerAudioCodec
      ? {
          audio: {
            codec: muxerAudioCodec,
            numberOfChannels,
            sampleRate: encodeSampleRate,
          },
        }
      : {}),
    fastStart: 'in-memory',
  });

  const videoEncoder = new VideoEncoder({
    output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
    error: (err) => {
      throw err;
    },
  });

  videoEncoder.configure({
    codec: videoCodec,
    width,
    height,
    bitrate: 900_000,
    framerate: encodeFps,
  });

  let audioEncoder: AudioEncoder | null = null;
  if (muxerAudioCodec && typeof AudioEncoder !== 'undefined') {
    audioEncoder = new AudioEncoder({
      output: (chunk, meta) => muxer.addAudioChunk(chunk, meta),
      error: (err) => {
        throw err;
      },
    });
    audioEncoder.configure({
      codec: audioEncoderCodec,
      numberOfChannels,
      sampleRate: encodeSampleRate,
      bitrate: 96_000,
    });
  }

  const totalEncodeFrames = Math.max(1, Math.ceil(durationSec * encodeFps));
  const frameDurationUs = Math.round(1_000_000 / encodeFps);

  for (let i = 0; i < totalEncodeFrames; i++) {
    if (i % (encodeFps * 15) === 0) {
      const pct = Math.min(99, Math.round((i / totalEncodeFrames) * 100));
      onProgress?.(`5シーン解説動画 (MP4) をエンコード中... (${pct}%)`);
      // Yield briefly to keep UI responsive and let encoder drain queue
      await new Promise((r) => setTimeout(r, 0));
    }

    const sec = i / encodeFps;
    const virtualFrame = Math.min(
      hydrated.totalFrames - 1,
      Math.round(sec * scriptFps)
    );

    drawDeepDiveFrame(ctx, hydrated.script, virtualFrame, {
      width,
      height,
      totalFrames: hydrated.totalFrames,
      forceQuoteFallback: renderOptions?.forceQuoteFallback,
    });

    const vf = new VideoFrame(canvas, {
      timestamp: Math.round(sec * 1_000_000),
      duration: frameDurationUs,
    });
    videoEncoder.encode(vf, { keyFrame: i === 0 || i % (encodeFps * 4) === 0 });
    vf.close();
  }

  if (audioEncoder && muxerAudioCodec) {
    onProgress?.('音声トラックをマルチプレクス中...');
    const chunkFrames = 960; // Divisible by 48kHz Opus 20ms frames and valid for AAC
    const totalSamples = effectiveChannelsData[0].length;
    for (let offset = 0; offset < totalSamples; offset += chunkFrames) {
      const rawRemaining = Math.min(chunkFrames, totalSamples - offset);
      const frameCount = muxerAudioCodec === 'opus' ? chunkFrames : rawRemaining;
      const planar = new Float32Array(frameCount * numberOfChannels);
      for (let ch = 0; ch < numberOfChannels; ch++) {
        planar.set(effectiveChannelsData[ch].subarray(offset, offset + rawRemaining), ch * frameCount);
      }
      const audioData = new AudioData({
        format: 'f32-planar',
        sampleRate: encodeSampleRate,
        numberOfFrames: frameCount,
        numberOfChannels,
        timestamp: Math.round((offset / encodeSampleRate) * 1_000_000),
        data: planar,
      });
      audioEncoder.encode(audioData);
      audioData.close();
    }
  }

  await videoEncoder.flush();
  if (audioEncoder) {
    await audioEncoder.flush();
  }
  videoEncoder.close();
  if (audioEncoder) {
    audioEncoder.close();
  }

  muxer.finalize();
  const { buffer } = muxer.target;
  const safeName =
    episode.title.replace(/[\\/:*?"<>|]/g, '_').slice(0, 56) || 'agentcast-deep-dive';

  return {
    blob: new Blob([buffer], { type: 'video/mp4' }),
    fileName: `${safeName}.mp4`,
    durationSec,
  };
}
