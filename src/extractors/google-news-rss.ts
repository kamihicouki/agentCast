import type { ExtractedCandidate } from '../shared/types';
import { canonicalizeUrl } from '../shared/url-utils';

/**
 * Lightweight RSS parser for Google News topic search feeds
 * (https://news.google.com/rss/search?q=<topic>&hl=ja&gl=JP&ceid=JP:ja).
 * Usable directly in the Service Worker without opening a browser tab.
 */
export function parseGoogleNewsRssXml(
  xmlText: string,
  topicTag?: string,
  maxItems = 4
): ExtractedCandidate[] {
  const items: ExtractedCandidate[] = [];
  const itemBlocks = xmlText.match(/<item>[\s\S]*?<\/item>/gi) || [];

  const decodeEntities = (raw: string): string =>
    raw
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&nbsp;/g, ' ');

  const readTag = (block: string, tag: string): string => {
    const match = new RegExp(
      `<${tag}[^>]*>(?:<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>|([\\s\\S]*?))<\\/${tag}>`,
      'i'
    ).exec(block);
    if (!match) return '';
    return decodeEntities(match[1] ?? match[2] ?? '').trim();
  };

  const stripHtml = (raw: string): string =>
    raw
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

  for (const block of itemBlocks.slice(0, maxItems)) {
    const title = readTag(block, 'title');
    const link = readTag(block, 'link');
    const rawDesc = readTag(block, 'description');
    const sourceName = readTag(block, 'source') || 'Google ニュース';
    const pubDate = readTag(block, 'pubDate');
    if (!title || !link) continue;

    const cleanDesc = stripHtml(rawDesc);
    const topicPrefix = topicTag ? `【関心トピック: ${topicTag}】` : '';
    const body =
      cleanDesc && cleanDesc !== title
        ? `${topicPrefix}${title}\n${cleanDesc}`
        : `${topicPrefix}${title}`;

    let publishedIso: string | undefined;
    if (pubDate) {
      const ts = Date.parse(pubDate);
      if (Number.isFinite(ts)) {
        publishedIso = new Date(ts).toISOString();
      }
    }

    items.push({
      source: 'google_news',
      url: canonicalizeUrl(link),
      title,
      author: sourceName,
      content: body,
      outboundUrls: [],
      publishedAt: publishedIso,
      engagementScore: 2.3,
    });
  }

  return items;
}
