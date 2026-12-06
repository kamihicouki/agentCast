import type { PodcastEpisode } from './types';

/**
 * Canonical Braun-era Dieter Rams design tokens from
 * `.agents/skills/rams-braun-ui/references/tokens.md`.
 *
 * Hard rules enforced:
 * - Warm-neutral chassis (#F2EFE9) covers >= 95% of rendered area (never #FFF or #000)
 * - Single functional accent (#E8501E) on one indicator dot (<= 1% area, budget <= 5%)
 * - Matte & flat: zero gradients, zero shadows, zero glows
 * - Typography: weights 400 / 500 only, lowercase UI labels, tabular numerals, left-aligned grid
 */
export const RAMS_THUMBNAIL_TOKENS = {
  width: 1280,
  height: 720,
  chassisWhite: '#F2EFE9',
  chassisWarm: '#E9E5DC',
  lineGrey: '#BDBAB2',
  textSecondary: '#6E6C66',
  charcoal: '#221F1A',
  accentOrange: '#E8501E',
  fontFamily:
    '"Neue Haas Grotesk", "Helvetica Now Text", Helvetica, Inter, "Hiragino Sans", "Noto Sans JP", Arial, sans-serif',
  monoFamily:
    'ui-monospace, "SF Mono", SFMono-Regular, Menlo, Monaco, Consolas, monospace',
} as const;

export interface ThumbnailCopy {
  brandLabel: string;
  dateLabel: string;
  durationLabel: string;
  headlineLines: string[];
  subline: string;
}

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function formatDateDots(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}.${m}.${day}`;
}

function formatDurationClock(totalSec: number): string {
  const safe = Math.max(0, Math.round(totalSec || 0));
  if (safe === 0) return '';
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60);
  const s = safe % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function estimateDisplayUnits(text: string): number {
  let units = 0;
  for (const ch of Array.from(text)) {
    const cp = ch.codePointAt(0) ?? 0;
    units += cp <= 0x00ff ? 0.56 : 1.0;
  }
  return units;
}

function truncateByUnits(text: string, maxUnits: number): string {
  if (estimateDisplayUnits(text) <= maxUnits) return text;
  let out = '';
  let units = 0;
  for (const ch of Array.from(text)) {
    const w = (ch.codePointAt(0) ?? 0) <= 0x00ff ? 0.56 : 1.0;
    if (units + w > maxUnits - 1) break;
    out += ch;
    units += w;
  }
  return `${out.trimEnd()}…`;
}

function forceEllipsisWithinUnits(text: string, maxUnits: number): string {
  const stripped = text.trimEnd().replace(/…+$/, '');
  if (estimateDisplayUnits(stripped) + 1.0 <= maxUnits) {
    return `${stripped}…`;
  }
  let out = '';
  let units = 0;
  for (const ch of Array.from(stripped)) {
    const w = (ch.codePointAt(0) ?? 0) <= 0x00ff ? 0.56 : 1.0;
    if (units + w > maxUnits - 1.0) break;
    out += ch;
    units += w;
  }
  return `${out.trimEnd()}…`;
}

function wrapByUnits(text: string, maxUnitsPerLine: number, maxLines: number): string[] {
  const lines: string[] = [];
  let current = '';
  let currentUnits = 0;
  const chars = Array.from(text.trim());

  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    const w = (ch.codePointAt(0) ?? 0) <= 0x00ff ? 0.56 : 1.0;
    if (currentUnits + w > maxUnitsPerLine && current.length > 0) {
      lines.push(current.trimEnd());
      if (lines.length >= maxLines) {
        const last = lines[maxLines - 1];
        lines[maxLines - 1] = forceEllipsisWithinUnits(last, maxUnitsPerLine);
        return lines;
      }
      current = ch === ' ' ? '' : ch;
      currentUnits = ch === ' ' ? 0 : w;
    } else {
      current += ch;
      currentUnits += w;
    }
  }

  if (current.trim().length > 0 && lines.length < maxLines) {
    lines.push(current.trim());
  }
  return lines;
}

function cleanHeadlineSegment(raw: string): string {
  return raw
    .replace(/^[\s・/｜|—–-]+|[\s・/｜|—–-]+$/g, '')
    .replace(/[！!]+/g, '')
    .trim();
}

/**
 * Extracts concise, honest headline lines and a quiet bottom subline
 * from an episode's title, subtitle, and chapters.
 */
export function extractThumbnailCopy(episode: PodcastEpisode): ThumbnailCopy {
  const dateLabel = formatDateDots(episode.createdAt);
  const totalSec =
    episode.totalDurationSec ||
    episode.chapters.reduce((sum, ch) => sum + (ch.durationSec || 0), 0);
  const durationLabel = formatDurationClock(totalSec);

  const rawTitle = (episode.title || 'agent cast').trim();

  // Split composite titles like "Topic A＆Topic B・Topic C" into primary lines + secondary subline
  const majorParts = rawTitle
    .split(/[・｜|—–]/)
    .map(cleanHeadlineSegment)
    .filter(Boolean);

  const primaryBlock = majorParts[0] || cleanHeadlineSegment(rawTitle) || 'agent cast';
  const ampParts = primaryBlock
    .split(/[＆&]/)
    .map(cleanHeadlineSegment)
    .filter(Boolean);

  let headlineLines: string[];
  if (ampParts.length >= 2) {
    headlineLines = [
      truncateByUnits(ampParts[0], 14.5),
      truncateByUnits(ampParts.slice(1).join(' / '), 14.5),
    ];
  } else {
    headlineLines = wrapByUnits(primaryBlock, 14.5, 2);
  }

  if (headlineLines.length === 0) {
    headlineLines = ['agent cast'];
  }

  // Build quiet bottom subline from remaining title segments or top non-opening chapters
  const subCandidates: string[] = [];
  if (majorParts.length > 1) {
    for (const part of majorParts.slice(1)) {
      if (part) subCandidates.push(part);
    }
  }

  if (subCandidates.length === 0) {
    const topicChapters = (episode.chapters || [])
      .map((ch) => cleanHeadlineSegment(ch.title))
      .filter(
        (t) =>
          t.length > 0 &&
          !/^(オープニング|導入|エンディング|まとめ)/i.test(t)
      );
    for (const chTitle of topicChapters.slice(0, 2)) {
      subCandidates.push(truncateByUnits(chTitle, 20));
    }
  }

  if (subCandidates.length === 0 && episode.subtitle) {
    subCandidates.push(cleanHeadlineSegment(episode.subtitle));
  }

  const subline = truncateByUnits(
    subCandidates.slice(0, 2).join('  /  ') || 'daily ai & tech podcast · kai & mio',
    34
  );

  return {
    brandLabel: 'agent cast',
    dateLabel,
    durationLabel,
    headlineLines,
    subline,
  };
}

/**
 * Builds a pure 1280x720 SVG thumbnail strictly adhering to `rams-braun-ui`.
 * Layout: 3 orthogonal zones separated by 1px #BDBAB2 hairlines on a #F2EFE9 matte chassis.
 */
export function buildRamsThumbnailSvg(episode: PodcastEpisode): string {
  const T = RAMS_THUMBNAIL_TOKENS;
  const copy = extractThumbnailCopy(episode);

  const topBarY = 124;
  const bottomBarY = 596;
  const leftColX = 112;
  const rightColX = 1168;
  const metaSplitX = 872;

  const headlineFontSize = copy.headlineLines.length === 1 ? 76 : 68;
  const headlineLineHeight = 104;
  const totalHeadlineH =
    headlineFontSize + (copy.headlineLines.length - 1) * headlineLineHeight;
  const zoneMidY = (topBarY + bottomBarY) / 2;
  const firstLineBaselineY = Math.round(
    zoneMidY - totalHeadlineH / 2 + headlineFontSize * 0.82
  );

  const headlineSvg = copy.headlineLines
    .map(
      (line, idx) =>
        `  <text x="${leftColX + 36}" y="${firstLineBaselineY + idx * headlineLineHeight}" fill="${T.charcoal}" font-family='${T.fontFamily}' font-size="${headlineFontSize}" font-weight="500" letter-spacing="0.01em">${escapeXml(line)}</text>`
    )
    .join('\n');

  const metaRightText = [copy.dateLabel, copy.durationLabel].filter(Boolean).join('  ');

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${T.width}" height="${T.height}" viewBox="0 0 ${T.width} ${T.height}">`,
    `  <rect width="${T.width}" height="${T.height}" fill="${T.chassisWhite}" />`,
    `  <!-- Orthogonal 1px structural hairlines -->`,
    `  <line x1="0" y1="${topBarY}" x2="${T.width}" y2="${topBarY}" stroke="${T.lineGrey}" stroke-width="1" />`,
    `  <line x1="0" y1="${bottomBarY}" x2="${T.width}" y2="${bottomBarY}" stroke="${T.lineGrey}" stroke-width="1" />`,
    `  <line x1="${leftColX}" y1="0" x2="${leftColX}" y2="${T.height}" stroke="${T.lineGrey}" stroke-width="1" />`,
    `  <line x1="${metaSplitX}" y1="0" x2="${metaSplitX}" y2="${topBarY}" stroke="${T.lineGrey}" stroke-width="1" />`,
    `  <line x1="${rightColX}" y1="${topBarY}" x2="${rightColX}" y2="${T.height}" stroke="${T.lineGrey}" stroke-width="1" />`,
    `  <!-- Single functional accent indicator (<= 1% chroma budget) -->`,
    `  <circle cx="56" cy="62" r="14" fill="${T.accentOrange}" />`,
    `  <!-- Top meta zone: lowercase brand + tabular date/duration -->`,
    `  <text x="${leftColX + 36}" y="73" fill="${T.charcoal}" font-family='${T.fontFamily}' font-size="30" font-weight="500" letter-spacing="0.02em">${escapeXml(copy.brandLabel)}</text>`,
    `  <text x="${metaSplitX + 36}" y="73" fill="${T.textSecondary}" font-family='${T.monoFamily}' font-size="28" font-weight="400" letter-spacing="0.03em">${escapeXml(metaRightText)}</text>`,
    `  <!-- Main headline zone (calm 500 weight, left-aligned on grid) -->`,
    headlineSvg,
    `  <!-- Bottom secondary topics zone -->`,
    `  <text x="${leftColX + 36}" y="668" fill="${T.textSecondary}" font-family='${T.fontFamily}' font-size="28" font-weight="400" letter-spacing="0.01em">${escapeXml(copy.subline)}</text>`,
    `</svg>`,
  ].join('\n');
}

/**
 * Draws the exact same `rams-braun-ui` 1280x720 cover onto an HTMLCanvasElement
 * for WebCodecs MP4 encoding and PNG thumbnail export.
 */
export function drawRamsThumbnailCanvas(episode: PodcastEpisode): HTMLCanvasElement {
  const T = RAMS_THUMBNAIL_TOKENS;
  const copy = extractThumbnailCopy(episode);

  const canvas = document.createElement('canvas');
  canvas.width = T.width;
  canvas.height = T.height;
  const ctx = canvas.getContext('2d')!;

  const topBarY = 124;
  const bottomBarY = 596;
  const leftColX = 112;
  const rightColX = 1168;
  const metaSplitX = 872;

  // 1. Matte warm off-white chassis (no gradients, no shadows, no glows)
  ctx.fillStyle = T.chassisWhite;
  ctx.fillRect(0, 0, T.width, T.height);

  // 2. Orthogonal 1px structural hairlines
  ctx.strokeStyle = T.lineGrey;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, topBarY + 0.5);
  ctx.lineTo(T.width, topBarY + 0.5);
  ctx.moveTo(0, bottomBarY + 0.5);
  ctx.lineTo(T.width, bottomBarY + 0.5);
  ctx.moveTo(leftColX + 0.5, 0);
  ctx.lineTo(leftColX + 0.5, T.height);
  ctx.moveTo(metaSplitX + 0.5, 0);
  ctx.lineTo(metaSplitX + 0.5, topBarY);
  ctx.moveTo(rightColX + 0.5, topBarY);
  ctx.lineTo(rightColX + 0.5, T.height);
  ctx.stroke();

  // 3. Single functional accent indicator dot (#E8501E)
  ctx.fillStyle = T.accentOrange;
  ctx.beginPath();
  ctx.arc(56, 62, 14, 0, Math.PI * 2);
  ctx.fill();

  // 4. Top meta zone (lowercase brand + tabular date/duration)
  ctx.fillStyle = T.charcoal;
  ctx.font = `500 30px ${T.fontFamily}`;
  ctx.fillText(copy.brandLabel, leftColX + 36, 73);

  const metaRightText = [copy.dateLabel, copy.durationLabel].filter(Boolean).join('  ');
  ctx.fillStyle = T.textSecondary;
  ctx.font = `400 28px ${T.monoFamily}`;
  ctx.fillText(metaRightText, metaSplitX + 36, 73);

  // 5. Main headline zone (calm 500 weight, left-aligned on grid)
  const headlineFontSize = copy.headlineLines.length === 1 ? 76 : 68;
  const headlineLineHeight = 104;
  const totalHeadlineH =
    headlineFontSize + (copy.headlineLines.length - 1) * headlineLineHeight;
  const zoneMidY = (topBarY + bottomBarY) / 2;
  const firstLineBaselineY = Math.round(
    zoneMidY - totalHeadlineH / 2 + headlineFontSize * 0.82
  );

  ctx.fillStyle = T.charcoal;
  ctx.font = `500 ${headlineFontSize}px ${T.fontFamily}`;
  const headlineMaxWidth = rightColX - (leftColX + 36) - 36;
  copy.headlineLines.forEach((line, idx) => {
    ctx.fillText(line, leftColX + 36, firstLineBaselineY + idx * headlineLineHeight, headlineMaxWidth);
  });

  // 6. Bottom secondary topics zone
  ctx.fillStyle = T.textSecondary;
  ctx.font = `400 28px ${T.fontFamily}`;
  ctx.fillText(copy.subline, leftColX + 36, 668, headlineMaxWidth);

  return canvas;
}

/**
 * Exports a 1280x720 PNG thumbnail Blob for an episode (ready for YouTube Studio upload).
 */
export async function renderEpisodeThumbnailPng(
  episode: PodcastEpisode
): Promise<{ blob: Blob; fileName: string }> {
  const canvas = drawRamsThumbnailCanvas(episode);
  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error('PNGサムネイルの生成に失敗しました。'))),
      'image/png'
    );
  });
  const safeName = episode.title.replace(/[\\/:*?"<>|]/g, '_').slice(0, 48) || 'agentcast';
  return {
    blob,
    fileName: `${safeName}_thumbnail.png`,
  };
}
