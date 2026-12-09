export const PRESET_FOCUS_TOPICS = [
  'AI',
  'テクノロジー',
  '開発トレンド',
  '主要ニュース',
  'ビジネス・経済',
  'ガジェット',
  'デザイン',
  'スタートアップ',
  '科学・医療',
  'ライフスタイル',
] as const;

export function parseFocusTopics(raw: string | undefined | null): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[・,、/／\n]+/)) {
    const trimmed = part.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function serializeFocusTopics(tags: string[]): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const t of tags) {
    const trimmed = t.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out.join('・');
}

export function addFocusTopic(raw: string | undefined | null, tag: string): string {
  const trimmed = tag.trim();
  if (!trimmed) return serializeFocusTopics(parseFocusTopics(raw));
  return serializeFocusTopics([...parseFocusTopics(raw), trimmed]);
}

export function removeFocusTopic(raw: string | undefined | null, tag: string): string {
  const trimmed = tag.trim();
  return serializeFocusTopics(parseFocusTopics(raw).filter((t) => t !== trimmed));
}

export function toggleFocusTopic(raw: string | undefined | null, tag: string): string {
  const trimmed = tag.trim();
  if (!trimmed) return serializeFocusTopics(parseFocusTopics(raw));
  const current = parseFocusTopics(raw);
  if (current.includes(trimmed)) {
    return serializeFocusTopics(current.filter((t) => t !== trimmed));
  }
  return serializeFocusTopics([...current, trimmed]);
}

const BROAD_GENERIC_TOPICS = new Set([
  '主要ニュース',
  'ニュース',
  '速報',
  '全般',
  '一般',
  '総合',
  'トレンド',
  'news',
  'general',
]);

const TOPIC_KEYWORD_EXPANSIONS: Record<string, string[]> = {
  ai: ['ai', '人工知能', '生成ai', 'llm', 'gpt', 'claude', 'gemini', 'openai', 'anthropic', 'エージェント', '機械学習', 'ディープラーニング', 'mcp'],
  'テクノロジー': ['テクノロジー', '技術', 'tech', '半導体', 'クラウド', 'ロボット', '量子', '宇宙', 'セキュリティ', 'サイバー', 'ハードウェア'],
  '開発トレンド': ['開発', 'プログラミング', 'エンジニア', 'github', 'oss', 'オープンソース', 'typescript', 'javascript', 'python', 'rust', 'react', 'ソフトウェア', 'フレームワーク', 'api', 'cli', 'devops'],
  'ビジネス・経済': ['ビジネス', '経済', '金融', '株価', '市場', '決算', '投資', '企業', '経営', '為替', '日銀', 'frb'],
  'ガジェット': ['ガジェット', 'スマホ', 'iphone', 'android', 'macbook', 'ipad', 'イヤホン', 'カメラ', 'ウェアラブル', 'デバイス'],
  'デザイン': ['デザイン', 'ui', 'ux', 'タイポグラフィ', 'インダストリアル', 'プロダクトデザイン', '建築', 'ブランディング'],
  'スタートアップ': ['スタートアップ', '資金調達', 'ベンチャー', '起業', 'ipo', 'vc', 'saas'],
  '科学・医療': ['科学', '医療', '研究', '論文', 'バイオ', 'ゲノム', '創薬', '宇宙', '物理', '気候'],
  'ライフスタイル': ['ライフスタイル', '暮らし', '健康', '睡眠', '食', '旅', '働き方', 'ミニマリズム'],
  '芸術': ['芸術', 'アート', '美術', '美術館', '展覧会', '現代アート', '音楽', '映画', '演劇', '写真', '彫刻', '建築', '工芸', 'カルチャー', '文化'],
  '教育': ['教育', '学校', '大学', '学習', '学び', 'リスキリング', '教材', '授業', '受験', '子ども', 'edtech', '研究機関', '教員'],
  '人文知': ['人文', '人文学', '哲学', '歴史', '思想', '社会学', '文学', '文化人類学', '倫理', '教養', '書籍', '批評', '言語学', '心理学', '宗教'],
};

export function isBroadGenericTopic(tag: string): boolean {
  return BROAD_GENERIC_TOPICS.has(tag.trim().toLowerCase());
}

/**
 * Returns specific (non-generic) focus topics suitable for targeted RSS/news search.
 */
export function getSearchableFocusTopics(raw: string | undefined | null, maxTopics = 6): string[] {
  return parseFocusTopics(raw)
    .filter((tag) => !isBroadGenericTopic(tag))
    .slice(0, maxTopics);
}

/**
 * Matches an article/item text against user-selected focus topics (including synonym expansions).
 * Excludes broad generic catch-all tags like "主要ニュース" so specific interests are prioritized.
 */
export function matchFocusTopics(text: string, rawFocusTopics: string | undefined | null): string[] {
  const tags = parseFocusTopics(rawFocusTopics);
  if (!text || tags.length === 0) return [];
  const lower = text.toLowerCase();
  const matched: string[] = [];

  for (const tag of tags) {
    if (isBroadGenericTopic(tag)) continue;
    const key = tag.toLowerCase();
    const keywords = TOPIC_KEYWORD_EXPANSIONS[key] || TOPIC_KEYWORD_EXPANSIONS[tag] || [key];
    const hit = keywords.some((kw) => {
      const k = kw.toLowerCase();
      if (k.length <= 2 && /^[a-z0-9]+$/.test(k)) {
        // Short ASCII keywords like "ai" or "ui": require non-ASCII-letter boundary to avoid matching "said"/"mail"
        return new RegExp(`(^|[^a-z0-9])${k}([^a-z0-9]|$)`, 'i').test(lower);
      }
      return lower.includes(k);
    });
    if (hit) {
      matched.push(tag);
    }
  }
  return matched;
}
