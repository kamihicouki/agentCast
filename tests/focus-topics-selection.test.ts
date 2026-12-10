import { describe, expect, it } from 'vitest';
import {
  getSearchableFocusTopics,
  matchFocusTopics,
} from '../src/shared/topic-utils';
import {
  buildPodcastScriptPrompt,
  filterFreshAndUniqueItems,
} from '../src/providers/prompt-builder';
import { parseGoogleNewsRssXml } from '../src/extractors/google-news-rss';
import { DEFAULT_SETTINGS, type FeedItem } from '../src/shared/types';

function makeItem(
  id: string,
  title: string,
  content: string,
  minutesAgo: number
): FeedItem {
  const ts = new Date(Date.now() - minutesAgo * 60_000).toISOString();
  return {
    id,
    source: 'google_news',
    url: `https://example.com/${id}`,
    canonicalUrl: `https://example.com/${id}`,
    title,
    author: 'Test Media',
    content,
    outboundUrls: [],
    publishedAt: ts,
    capturedAt: ts,
    excerpt: content.slice(0, 80),
    engagementScore: 1,
    consumedInEpisodeId: null,
  };
}

describe('Focus topics matching, round-robin selection, RSS parser, and prompt emphasis', () => {
  const focusTopics = 'ai・テクノロジー・開発トレンド・主要ニュース・芸術・教育・人文知';

  it('matches specific focus topics via synonyms and excludes broad generic catch-alls', () => {
    expect(getSearchableFocusTopics(focusTopics)).toEqual([
      'ai',
      'テクノロジー',
      '開発トレンド',
      '芸術',
      '教育',
      '人文知',
    ]);
    expect(matchFocusTopics('国立西洋美術館で現代アートの特別展覧会が開幕', focusTopics)).toContain('芸術');
    expect(matchFocusTopics('大学教育におけるリスキリングと新教材の活用', focusTopics)).toContain('教育');
    expect(matchFocusTopics('現代哲学と人文学から考える技術倫理の書籍', focusTopics)).toContain('人文知');
    expect(matchFocusTopics('OpenAIが新しいLLMエージェントを発表', focusTopics)).toContain('ai');
    // Short ASCII "ai" must not falsely match inside "mail" or "said"
    expect(matchFocusTopics('The official said mail delivery was delayed', 'ai')).toEqual([]);
  });

  it('promotes matching focus-topic items via round-robin above newer unrelated general news', () => {
    const items: FeedItem[] = [
      makeItem('gen-1', '国会で審議が続く法案の行方', '政治の最新動向です', 1),
      makeItem('gen-2', '各地で週末の天気が崩れる見込み', '気象庁の発表です', 2),
      makeItem('gen-3', 'プロ野球のオープン戦結果まとめ', 'スポーツ速報です', 3),
      makeItem('ai-1', 'Gemini新モデルのエージェント機能', '生成AIの最新アップデート', 10),
      makeItem('art-1', '東京の美術館で現代芸術の大型展覧会', 'アートと建築の特別展示', 30),
      makeItem('edu-1', '大学教育のカリキュラムが刷新', '教育現場での新しい学び方', 40),
      makeItem('hum-1', '人文学と哲学から読み解く現代社会', '思想史の新刊レビュー', 50),
    ];

    const res = filterFreshAndUniqueItems(items, [], { focusTopics });
    const top4Ids = res.kept.slice(0, 4).map((i) => i.id);
    expect(top4Ids).toEqual(['ai-1', 'art-1', 'edu-1', 'hum-1']);
    // General news items are retained after matched items
    expect(res.kept.slice(4).map((i) => i.id)).toEqual(['gen-1', 'gen-2', 'gen-3']);
  });

  it('annotates matched focus topics and adds top-priority focus-topic rule in the script prompt', () => {
    const items = [
      makeItem('art-1', '現代美術の新展覧会', '美術館で開催されるアートイベント', 15),
    ];
    const prompt = buildPodcastScriptPrompt(items, {
      ...DEFAULT_SETTINGS,
      focusTopics,
    });
    expect(prompt).toContain('関心トピックスの最優先採用とバランス配分（最重要）');
    expect(prompt).toContain('一致トピック: 芸術');
  });

  it('parses Google News RSS XML and attaches the focus topic prefix', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0"><channel>
        <item>
          <title>現代アートと建築の融合展が開幕 - 美術手帖</title>
          <link>https://news.google.com/rss/articles/CBMiTest123</link>
          <pubDate>Wed, 09 Dec 2026 10:00:00 GMT</pubDate>
          <description><![CDATA[<a href="https://example.com">詳細記事</a> 美術館での新作展示]]></description>
          <source url="https://bijutsutecho.com">美術手帖</source>
        </item>
      </channel></rss>`;

    const parsed = parseGoogleNewsRssXml(xml, '芸術', 3);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].source).toBe('google_news');
    expect(parsed[0].author).toBe('美術手帖');
    expect(parsed[0].content).toContain('【関心トピック: 芸術】');
  });
});
