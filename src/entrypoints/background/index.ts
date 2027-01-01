import {
  clearPublishMedia,
  db,
  getPublishMedia,
  getSettings,
  getUnreadQueue,
  ingestCandidates,
  makeChapterKey,
  markItemsConsumed,
  migrateLegacyApiKeys,
  saveSettings,
} from '../../storage/db';
import {
  INITIAL_PLAYBACK_STATE,
  PATROL_SOURCE_IDS,
  SOURCE_META,
  resolvePatrolDepth,
  type CustomSiteConfig,
  type ExtractedCandidate,
  type ExtensionSettings,
  type FeedItem,
  type PlaybackState,
  type PodcastEpisode,
  type ReadableTabSummary,
  type SidePanelScope,
  type SourceId,
  type TabGroupSummary,
} from '../../shared/types';
import {
  computeJobProgress,
  defaultChapterTtsSec,
  estimateScriptGenerationSec,
} from '../../shared/progress-utils';
import type {
  CustomExtractRule,
  ExtractionResultPayload,
  PendingPublishJob,
  PublishPipelineStatus,
  RuntimeRequest,
} from '../../shared/messages';
import {
  isFatalPaidApiError,
  MAX_PAID_CALLS_PER_JOB,
  withPaidApiJobBudget,
} from '../../shared/api-budget-guard';
import { DATA_CONSENT_KEY, DATA_CONSENT_REQUIRED, hasDataConsent, requireDataConsent } from '../../shared/data-consent';
import { canReadPage, matchesPassiveSite, toOriginPattern } from '../../shared/permissions';
import {
  buildXPostPayload,
  buildYouTubeMetadata,
  buildYouTubeStudioUploadUrl,
  isXTwoStepReplyMode,
  readBlobChunkAsBase64,
  shouldAttachThumbnailToXPost,
  shouldAttachVideoToXPost,
} from '../../shared/publish-utils';
import { parseZennRssXml } from '../../extractors/zenn';
import { parseGoogleNewsRssXml } from '../../extractors/google-news-rss';
import { getSearchableFocusTopics } from '../../shared/topic-utils';
import { parseGenericRssOrAtomXml } from '../../extractors/custom-site';
import {
  createDemoEpisode,
  filterFreshAndUniqueItems,
  type RecentTopicDigest,
} from '../../providers/prompt-builder';
import {
  generateMarkdownWithGemini,
  generateScriptWithGemini,
  synthesizeChapterWithGeminiTts,
} from '../../providers/gemini-api';
import {
  generateMarkdownWithOpenAI,
  generateScriptWithOpenAI,
  synthesizeChapterWithOpenAITts,
} from '../../providers/openai-api';
import {
  DOSSIER_SENTINEL,
  SCENESCRIPT_SENTINEL,
  buildStage1DossierPrompt,
  buildStage2RepairPrompt,
  buildStage2SceneScriptPrompt,
  extractStage1Dossier,
  parseAndValidateSceneScriptResponse,
} from '../../deep-dive/prompts';
import {
  SAMPLE_DEEP_DIVE_DOSSIER,
  buildDeepDiveYoutubeDescription,
  convertSceneScriptToPodcastChapters,
  createSampleDeepDiveScript,
  hydrateSceneScriptTiming,
  validateSceneScript,
} from '../../deep-dive/scene-script';
import {
  AGENTCAST_NOTEBOOK_NAME,
  generateScriptViaWebSession,
  organizePastGeminiScriptsToNotebook,
  runPromptViaWebSession,
} from '../../providers/personal-only/web-llm-bridge';
import {
  getDevBuildStatus,
  startDevAutoReloader,
} from '../../providers/personal-only/dev-reloader';
import {
  injectAiStudioKeyHelper,
  verifyGeminiApiKey,
} from '../../providers/personal-only/aistudio-key-helper';
import {
  injectOpenAiKeyHelper,
  verifyOpenAiApiKey,
} from '../../providers/personal-only/openai-key-helper';
import {
  injectXPublishHelper,
  injectYouTubePublishHelper,
} from '../../providers/personal-only/publish-helpers';
import { generateTextWithGemini } from '../../providers/gemini-api';
import { generateTextWithOpenAI } from '../../providers/openai-api';
import {
  fetchVideoSourceMaterial,
  summarizeYouTubeVideo,
  type DigestLlmRunner,
} from '../../providers/video-digest';
import { extractYouTubeVideoId } from '../../extractors/youtube';
import {
  addWatchTarget,
  buildRadarCandidates,
  importXFollowing,
  importYouTubeSubscriptions,
  runRadarCheck,
  type RadarDeps,
} from './radar';

const ALARM_MORNING_CAST = 'agentcast_scheduled_generation';
const PATROL_GROUP_TITLE = 'agentCast 巡回中';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let latestPlaybackState: PlaybackState = { ...INITIAL_PLAYBACK_STATE };
let isJobRunning = false;
let currentJobMessage = '';
let currentJobProgress: number | null = null;
let currentJobStartedAt: number | null = null;
let currentJobEstimatedRemainingSec: number | null = null;
let lastJobError = '';
let badgeClearTimer: ReturnType<typeof setTimeout> | null = null;
let isResynthRunning = false;
let currentResynthMessage = '';
let activeResynthEpisodeId: string | null = null;
/** videoId → progress message for in-flight YouTube digests (not exclusive with patrol jobs). */
const digestInProgress = new Map<string, string>();

let activeSidePanelScope: SidePanelScope = 'window';

function setActionBadge(text: string, color?: string, autoClearMs?: number): void {
  if (badgeClearTimer) {
    clearTimeout(badgeClearTimer);
    badgeClearTimer = null;
  }
  try {
    void chrome.action?.setBadgeText?.({ text });
    if (color) {
      void chrome.action?.setBadgeBackgroundColor?.({ color });
    }
    if (autoClearMs && text) {
      badgeClearTimer = setTimeout(() => {
        badgeClearTimer = null;
        if (!isJobRunning) {
          void chrome.action?.setBadgeText?.({ text: '' });
        }
      }, autoClearMs);
    }
  } catch {
    // Ignore if action badge API is unavailable
  }
}

async function applySidePanelScope(scope: SidePanelScope, keepOpenTabId?: number): Promise<void> {
  activeSidePanelScope = scope;
  try {
    if (scope === 'tab') {
      let activeTabId = keepOpenTabId;
      if (typeof activeTabId !== 'number') {
        const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
        activeTabId = activeTab?.id;
      }
      if (typeof activeTabId === 'number') {
        await chrome.sidePanel.setOptions({
          tabId: activeTabId,
          path: 'sidepanel.html',
          enabled: true,
        });
      }
      await chrome.sidePanel.setOptions({ enabled: false });
      await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false });
    } else {
      await chrome.sidePanel.setOptions({ path: 'sidepanel.html', enabled: true });
      await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
    }
  } catch (err) {
    console.warn('[agentCast] sidePanel scope configuration warning:', err);
  }
}

chrome.action?.onClicked?.addListener((tab) => {
  if (activeSidePanelScope !== 'tab' || !tab.id) return;
  const tabId = tab.id;
  void chrome.sidePanel.setOptions({ tabId, path: 'sidepanel.html', enabled: true });
  void chrome.sidePanel.open({ tabId }).catch((err) => {
    console.warn('[agentCast] sidePanel.open warning:', err);
  });
});

// Initialize Side Panel scope from saved settings
void getSettings()
  .then((s) => applySidePanelScope(s.sidePanelScope || 'window'))
  .catch(() => {
    void chrome.sidePanel
      .setPanelBehavior({ openPanelOnActionClick: true })
      .catch((err) => console.warn('[agentCast] sidePanel.setPanelBehavior warning:', err));
  });

// Guard Dev Auto-Reloader during playback, generation, resynthesis, and digest jobs!
let isDeepDiveRunning = false;
let currentDeepDiveMessage = '';
let currentDeepDiveProgress: number | null = null;
let lastDeepDiveError = '';

startDevAutoReloader(
  () =>
    latestPlaybackState.isPlaying ||
    isJobRunning ||
    isResynthRunning ||
    isDeepDiveRunning ||
    digestInProgress.size > 0
);

/**
 * Marks any orphaned "generating_script / synthesizing_audio / collecting" episodes left behind
 * by a previous Service Worker restart or crash as failed so they don't clutter the dropdown forever.
 */
async function cleanupStaleEpisodes(deleteStale = false): Promise<number> {
  const all = await db.episodes.toArray();
  const now = Date.now();
  let affected = 0;

  for (const ep of all) {
    const isPending =
      ep.status === 'collecting' ||
      ep.status === 'generating_script' ||
      ep.status === 'synthesizing_audio';
    if (!isPending && !(deleteStale && ep.status === 'error')) continue;

    const lastTouch = Date.parse(ep.updatedAt || ep.createdAt) || 0;
    const isActiveResynthTarget = isResynthRunning && activeResynthEpisodeId === ep.id;
    const isOrphaned =
      !isJobRunning &&
      !isDeepDiveRunning &&
      !isActiveResynthTarget &&
      (deleteStale || now - lastTouch > 150_000);
    if (!isOrphaned) continue;

    if (deleteStale || ep.chapters.length === 0) {
      await deleteEpisodeById(ep.id);
    } else {
      await db.episodes.update(ep.id, {
        status: 'error',
        statusDetail: undefined,
        errorMessage: '前回の生成が途中で中断されました。',
        updatedAt: new Date().toISOString(),
      });
    }
    affected++;
  }

  if (affected > 0) {
    broadcastEvent({ type: 'EPISODES_UPDATED' });
  }
  return affected;
}

async function deleteEpisodeById(episodeId: string): Promise<void> {
  await db.transaction('rw', db.episodes, db.chapterAudio, db.deepDiveScripts, async () => {
    await db.episodes.delete(episodeId);
    await db.chapterAudio.where('episodeId').equals(episodeId).delete();
    await db.deepDiveScripts.delete(episodeId);
  });
  broadcastEvent({ type: 'EPISODES_UPDATED' });
  broadcastEvent({ type: 'DEEP_DIVE_UPDATED' });
}

// Run orphan cleanup shortly after Service Worker startup
void cleanupStaleEpisodes(false);

chrome.runtime.onInstalled.addListener(async () => {
  await cleanupStaleEpisodes(true);
  const existingCount = await db.episodes.count();
  if (existingCount === 0) {
    const settings = await getSettings();
    const demo = createDemoEpisode(settings);
    await db.episodes.put(demo);
  }
  await syncDailyAlarm();
});

async function syncDailyAlarm(): Promise<void> {
  await chrome.alarms.clear(ALARM_MORNING_CAST);
  if (!(await hasDataConsent())) return;
  const settings = await getSettings();
  if (!settings.autoScheduleEnabled) return;

  const [hh, mm] = (settings.autoScheduleTime || '07:30').split(':').map(Number);
  const now = new Date();
  const next = new Date();
  next.setHours(Number.isFinite(hh) ? hh : 7, Number.isFinite(mm) ? mm : 30, 0, 0);
  if (next.getTime() <= now.getTime()) {
    next.setDate(next.getDate() + 1);
  }

  await chrome.alarms.create(ALARM_MORNING_CAST, {
    when: next.getTime(),
    periodInMinutes: 24 * 60,
  });
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes[DATA_CONSENT_KEY]) {
    pendingPublishJob = null;
    pendingPublishTabId = undefined;
    void (async () => {
      if (await hasDataConsent()) await migrateLegacyApiKeys();
      await syncDailyAlarm();
    })().catch(console.error);
  }
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_MORNING_CAST) {
    void runBackgroundJob('定時巡回＆番組編成を開始しました...', async () => {
      if (!(await hasDataConsent()) || !(await getSettings()).autoScheduleEnabled) return;
      await patrolAndGenerateEpisode();
    });
  }
});

let creatingOffscreen: Promise<void> | null = null;
async function ensureOffscreenDocument(): Promise<void> {
  const offscreenUrl = chrome.runtime.getURL('offscreen.html');
  const existingContexts = await chrome.runtime.getContexts({
    contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
    documentUrls: [offscreenUrl],
  });

  if (existingContexts.length > 0) return;

  if (creatingOffscreen) {
    await creatingOffscreen;
    return;
  }

  creatingOffscreen = chrome.offscreen
    .createDocument({
      url: 'offscreen.html',
      reasons: [chrome.offscreen.Reason.AUDIO_PLAYBACK],
      justification:
        'Side Panelの開閉やタブ移動に依存せずポッドキャスト音声とMediaSession、長時間生成ジョブの安定動作を維持するため',
    })
    .finally(() => {
      creatingOffscreen = null;
    });

  await creatingOffscreen;
}

/**
 * Maintains an active Port to the Offscreen Document for the duration of a long-running job,
 * preventing Chrome MV3 from terminating the Service Worker after 30 seconds of idle time.
 */
async function withServiceWorkerKeepAlive<T>(fn: () => Promise<T>): Promise<T> {
  let port: chrome.runtime.Port | null = null;
  let pingTimer: ReturnType<typeof setInterval> | null = null;

  try {
    await ensureOffscreenDocument();
    port = chrome.runtime.connect({ name: 'agentcast-keepalive' });
    pingTimer = setInterval(() => {
      try {
        port?.postMessage({ type: 'PING', ts: Date.now() });
      } catch {
        // Ignore if port already closed
      }
    }, 15_000);
    return await fn();
  } finally {
    if (pingTimer) clearInterval(pingTimer);
    try {
      port?.disconnect();
    } catch {
      // Ignore
    }
  }
}

function broadcastEvent(payload: Record<string, unknown>): void {
  chrome.runtime.sendMessage(payload).catch(() => {});
}

function updateJobProgress(
  message: string,
  progress?: { percent?: number | null; estimatedRemainingSec?: number | null }
): void {
  currentJobMessage = message;
  if (progress) {
    if (progress.percent !== undefined) {
      currentJobProgress = progress.percent;
    }
    if (progress.estimatedRemainingSec !== undefined) {
      currentJobEstimatedRemainingSec = progress.estimatedRemainingSec;
    }
  }
  if (isJobRunning) {
    const badgeText =
      typeof currentJobProgress === 'number' && currentJobProgress > 0
        ? `${Math.min(99, Math.round(currentJobProgress))}%`
        : '…';
    setActionBadge(badgeText, '#D95B34');
  }
  broadcastEvent({
    type: 'PATROL_PROGRESS',
    message,
    isJobRunning,
    progressPercent: currentJobProgress,
    jobStartedAt: currentJobStartedAt,
    estimatedRemainingSec: currentJobEstimatedRemainingSec,
  });
}

function updateResynthProgress(message: string): void {
  currentResynthMessage = message;
  broadcastEvent({ type: 'RESYNTH_PROGRESS', message, isResynthRunning });
}

async function runBackgroundJob(
  initialMessage: string,
  task: () => Promise<{ warnings?: string[] } | void>
): Promise<void> {
  if (isJobRunning) return;
  isJobRunning = true;
  lastJobError = '';
  currentJobStartedAt = Date.now();
  currentJobProgress = 5;
  currentJobEstimatedRemainingSec = null;
  updateJobProgress(initialMessage, { percent: 5, estimatedRemainingSec: null });

  let failed = false;
  try {
    const res = await withServiceWorkerKeepAlive(task);
    if (res && Array.isArray(res.warnings) && res.warnings.length > 0) {
      lastJobError = res.warnings.join(' / ');
      broadcastEvent({ type: 'JOB_WARNING', message: lastJobError });
    }
  } catch (err) {
    failed = true;
    lastJobError = err instanceof Error ? err.message : String(err);
    broadcastEvent({ type: 'JOB_ERROR', message: lastJobError });
  } finally {
    isJobRunning = false;
    currentJobProgress = null;
    currentJobStartedAt = null;
    currentJobEstimatedRemainingSec = null;
    updateJobProgress('');
    if (failed) {
      setActionBadge('!', '#C62828', 60_000);
    } else {
      setActionBadge('OK', '#2E7D32', 15_000);
    }
    broadcastEvent({ type: 'JOB_FINISHED', error: lastJobError });
  }
}

async function runResynthJob(
  initialMessage: string,
  task: () => Promise<{ warnings?: string[] } | void>
): Promise<void> {
  if (isResynthRunning) return;
  isResynthRunning = true;
  updateResynthProgress(initialMessage);

  let resynthError = '';
  try {
    const res = await withServiceWorkerKeepAlive(task);
    if (res && Array.isArray(res.warnings) && res.warnings.length > 0) {
      resynthError = res.warnings.join(' / ');
      broadcastEvent({ type: 'JOB_WARNING', message: resynthError });
    }
  } catch (err) {
    resynthError = err instanceof Error ? err.message : String(err);
    broadcastEvent({ type: 'RESYNTH_ERROR', message: resynthError });
  } finally {
    isResynthRunning = false;
    activeResynthEpisodeId = null;
    updateResynthProgress('');
    broadcastEvent({ type: 'RESYNTH_FINISHED', error: resynthError });
  }
}

async function waitForTabReady(tabId: number, timeoutMs = 16000): Promise<void> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const tab = await chrome.tabs.get(tabId);
      if (tab.status === 'complete') return;
    } catch {
      return;
    }
    await sleep(350);
  }
}

// Automatically inject content.js on user-added custom sites with passiveEnabled
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status !== 'complete' || !tab.url) return;
  const pageUrl = tab.url;
  void (async () => {
    if (!(await hasDataConsent())) return;
    const settings = await getSettings();
    if (settings.passiveCaptureEnabled !== true || !matchesPassiveSite(pageUrl, settings.customSites)
        || !(await canReadPage(pageUrl))) return;
    try {
      await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
    } catch {
      // Restricted page or tab closed
    }
  })().catch(console.error);
});

async function extractFromTab(
  tabId: number,
  scrollSteps = 0,
  customRule?: CustomExtractRule
): Promise<ExtractionResultPayload> {
  if (DATA_CONSENT_REQUIRED) {
    await requireDataConsent();
    const { url } = await chrome.tabs.get(tabId);
    if (!url || !(await canReadPage(url))) {
      return { blocked: true, blockMessage: '許可済みの HTTPS ページのみ読み取れます。', candidates: [] };
    }
  }
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['content.js'],
    });
  } catch {
    // Content script might already be active or URL is restricted (chrome://)
  }

  const response = (await chrome.tabs
    .sendMessage(tabId, {
      type: 'CONTENT_EXTRACT_NOW',
      scrollSteps,
      customRule,
    } satisfies RuntimeRequest)
    .catch(() => null)) as ExtractionResultPayload | null;

  if (!response) {
    return {
      blocked: false,
      candidates: [],
    };
  }
  return response;
}

async function captureActiveTab(): Promise<{
  inserted: number;
  updated: number;
  items: FeedItem[];
  warning?: string;
}> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (
    !tab?.id ||
    !tab.url ||
    !toOriginPattern(tab.url)
  ) {
    throw new Error('現在のタブは読み取り対象外のページ（Chrome内部ページ等）です。');
  }

  const res = await extractFromTab(tab.id, 0);
  if (res.blocked) {
    return { inserted: 0, updated: 0, items: [], warning: res.blockMessage };
  }

  const stored = await ingestCandidates(res.candidates);
  broadcastEvent({ type: 'QUEUE_UPDATED' });
  return { inserted: stored.inserted, updated: stored.updated, items: stored.items };
}

async function listUserTabGroups(): Promise<TabGroupSummary[]> {
  if (!chrome.tabGroups?.query) return [];
  const groups = await chrome.tabGroups.query({});
  const summaries: TabGroupSummary[] = [];

  for (const g of groups) {
    if (g.title === PATROL_GROUP_TITLE) continue;
    const tabs = await chrome.tabs.query({ groupId: g.id });
    const readableTabs = tabs.filter(
      (t) =>
        t.url &&
        !t.url.startsWith('chrome://') &&
        !t.url.startsWith('chrome-extension://')
    );
    if (readableTabs.length === 0) continue;

    summaries.push({
      id: g.id,
      title: g.title || `無題グループ (${g.color})`,
      color: g.color,
      tabCount: readableTabs.length,
    });
  }

  return summaries;
}

async function patrolTabs(
  tabs: chrome.tabs.Tab[],
  progressLabel: string,
  emptyError: string
): Promise<{
  inserted: number;
  items: FeedItem[];
  warnings: string[];
}> {
  const readableTabs = tabs.filter(
    (t): t is chrome.tabs.Tab & { id: number; url: string } =>
      Boolean(t.id && t.url && toOriginPattern(t.url))
  );

  if (readableTabs.length === 0) {
    throw new Error(emptyError);
  }

  let totalInserted = 0;
  const collectedItems: FeedItem[] = [];
  const warnings: string[] = [];

  for (let i = 0; i < readableTabs.length; i++) {
    const t = readableTabs[i];
    updateJobProgress(
      `${progressLabel} (${i + 1}/${readableTabs.length}): ${(t.title || t.url).slice(0, 28)}…`,
      computeJobProgress('patrol', { current: i, total: readableTabs.length })
    );

    const extracted = await extractFromTab(t.id, 0);
    if (extracted.blocked) {
      warnings.push(`${t.title || t.url}: ${extracted.blockMessage || 'スキップ'}`);
      continue;
    }

    const saved = await ingestCandidates(extracted.candidates.slice(0, 12));
    totalInserted += saved.inserted;
    collectedItems.push(...saved.items);
    broadcastEvent({ type: 'QUEUE_UPDATED' });
  }

  return { inserted: totalInserted, items: collectedItems, warnings };
}

async function patrolTabGroup(groupId: number): Promise<{
  inserted: number;
  items: FeedItem[];
  warnings: string[];
}> {
  const tabs = await chrome.tabs.query({ groupId });
  return patrolTabs(
    tabs,
    'タブグループ巡回中',
    '選択したタブグループに読み取り可能なWebページがありません。'
  );
}

async function patrolAllTabs(): Promise<{
  inserted: number;
  items: FeedItem[];
  warnings: string[];
}> {
  const tabs = await chrome.tabs.query({ currentWindow: true });
  return patrolTabs(
    tabs,
    '全タブ取り込み中',
    '現在のウィンドウに読み取り可能なWebページがありません。'
  );
}

interface DeepFetchTask {
  candidate: ExtractedCandidate;
  targetUrl: string;
  mode: 'article' | 'outbound_enrich';
}

async function enrichYouTubeCandidates(
  candidates: ExtractedCandidate[],
  limit: number
): Promise<ExtractedCandidate[]> {
  if (limit <= 0) return candidates;
  const enriched = [...candidates];
  let done = 0;
  for (let i = 0; i < enriched.length && done < limit; i++) {
    const c = enriched[i];
    const vid = extractYouTubeVideoId(c.url);
    if (!vid) continue;
    done++;
    const cached = await db.videoDigests.get(vid);
    if (cached) {
      enriched[i] = {
        ...c,
        content: `${c.content}\n【AI事前要約】${cached.oneLiner} ${cached.summary.join(' ')}（判定: ${cached.verdict}）`,
      };
      continue;
    }
    try {
      updateJobProgress(`YouTube 動画の詳細を取得中 (${done}/${limit}): ${c.title.slice(0, 24)}…`);
      const material = await fetchVideoSourceMaterial(c.url);
      const extra = material.transcript
        ? `【字幕抜粋】${material.transcript.slice(0, 1400)}`
        : material.info.description
          ? `【概要欄】${material.info.description.slice(0, 1000)}`
          : '';
      if (extra) {
        enriched[i] = { ...c, content: `${c.content}\n${extra}` };
      }
    } catch {
      // Keep original feed card candidate on fetch failure
    }
  }
  return enriched;
}

async function patrolSources(requestedSources?: SourceId[]): Promise<{
  inserted: number;
  warnings: string[];
}> {
  const settings = await getSettings();
  const removedSet = new Set(settings.removedBuiltinSources || []);
  const targetSources: SourceId[] =
    requestedSources ||
    PATROL_SOURCE_IDS.filter((s) => settings.enabledSources[s] && !removedSet.has(s));

  let totalInserted = 0;
  const warnings: string[] = [];
  const deepFetchQueue: DeepFetchTask[] = [];

  // 1. Fast RSS check for Zenn first (zero tab overhead!)
  if (targetSources.includes('zenn') && await canReadPage('https://zenn.dev/feed')) {
    const zennDepth = resolvePatrolDepth('zenn', settings.sourcePatrolDepth?.zenn);
    try {
      updateJobProgress('Zenn トレンドフィードを取得中...');
      const rssRes = await fetch('https://zenn.dev/feed', { redirect: 'error' });
      if (rssRes.ok) {
        const xml = await rssRes.text();
        const rssCandidates = parseZennRssXml(xml).slice(0, zennDepth.maxItems);
        const res = await ingestCandidates(rssCandidates);
        totalInserted += res.inserted;
        if (zennDepth.deepFetchLimit > 0) {
          for (const c of rssCandidates
            .filter((x) => x.needsFullArticleFetch)
            .slice(0, zennDepth.deepFetchLimit)) {
            deepFetchQueue.push({ candidate: c, targetUrl: c.url, mode: 'article' });
          }
        }
      }
    } catch {
      // Proceed to tab fallback
    }
  }

  // 1b. Fast Google News RSS search for user's configured focus topics (zero tab overhead!)
  if (targetSources.includes('google_news') && (await canReadPage('https://news.google.com/'))) {
    const topicQueries = getSearchableFocusTopics(settings.focusTopics, 6);
    if (topicQueries.length > 0) {
      updateJobProgress(`関心トピック（${topicQueries.join('・')}）の最新ニュースを取得中...`);
      await Promise.all(
        topicQueries.map(async (topic) => {
          try {
            const rssUrl = `https://news.google.com/rss/search?q=${encodeURIComponent(topic)}&hl=ja&gl=JP&ceid=JP:ja`;
            const rssRes = await fetch(rssUrl);
            if (!rssRes.ok) return;
            const xml = await rssRes.text();
            const candidates = parseGoogleNewsRssXml(xml, topic, 3);
            if (candidates.length > 0) {
              const res = await ingestCandidates(candidates);
              totalInserted += res.inserted;
            }
          } catch {
            // Non-fatal: continue with regular patrol sources
          }
        })
      );
    }
  }

  // 2. Controlled single background tab patrol grouped clearly as "agentCast 巡回中"
  const patrolTab = await chrome.tabs.create({ url: 'about:blank', active: false });
  const patrolTabId = patrolTab.id;

  if (patrolTabId) {
    try {
      // Visually group the patrol tab in Chrome so it never confuses the user
      if (chrome.tabs.group && chrome.tabGroups?.update) {
        try {
          const groupId = await chrome.tabs.group({ tabIds: [patrolTabId] });
          await chrome.tabGroups.update(groupId, {
            title: PATROL_GROUP_TITLE,
            color: 'orange',
            collapsed: false,
          });
        } catch {
          // Tab group creation can fail in popup/incognito windows; safe to proceed
        }
      }

      for (const source of targetSources) {
        const meta = SOURCE_META[source];
        if (!meta?.startUrl) continue;
        if (DATA_CONSENT_REQUIRED && !(await canReadPage(meta.startUrl))) {
          warnings.push(`${meta.shortLabel}: サイトへのアクセス許可が必要です。`);
          continue;
        }
        const depth = resolvePatrolDepth(source, settings.sourcePatrolDepth?.[source]);

        updateJobProgress(
          `${meta.shortLabel} を読み取り中（深さ: ${depth.preset} / スクロール${depth.scrollSteps}回）...`
        );

        await chrome.tabs.update(patrolTabId, { url: meta.startUrl });
        await waitForTabReady(patrolTabId, 16000);
        await sleep(
          source === 'x' || source === 'google_news' || source === 'youtube' ? 2400 : 1500
        );

        const extracted = await extractFromTab(patrolTabId, depth.scrollSteps);

        if (extracted.blocked) {
          warnings.push(`${meta.shortLabel}: ${extracted.blockMessage || 'スキップしました'}`);
          continue;
        }

        let limited = extracted.candidates.slice(0, depth.maxItems);

        // Deep YouTube enrichment: attach cached digest or transcript/description for top N videos
        if (source === 'youtube' && depth.deepFetchLimit > 0) {
          limited = await enrichYouTubeCandidates(limited, depth.deepFetchLimit);
        }

        const saved = await ingestCandidates(limited);
        totalInserted += saved.inserted;

        if (depth.deepFetchLimit > 0) {
          if (source === 'x' && depth.followOutboundLinks) {
            const withOutbound = [...limited]
              .filter((c) => c.outboundUrls[0]?.startsWith('http'))
              .sort((a, b) => (b.engagementScore ?? 0) - (a.engagementScore ?? 0))
              .slice(0, depth.deepFetchLimit);
            for (const c of withOutbound) {
              deepFetchQueue.push({
                candidate: c,
                targetUrl: c.outboundUrls[0],
                mode: 'outbound_enrich',
              });
            }
          } else if (source !== 'youtube') {
            for (const c of limited
              .filter((x) => x.needsFullArticleFetch)
              .slice(0, depth.deepFetchLimit)) {
              deepFetchQueue.push({ candidate: c, targetUrl: c.url, mode: 'article' });
            }
          }
        }

        broadcastEvent({ type: 'QUEUE_UPDATED' });
        await sleep(700 + Math.floor(Math.random() * 500));
      }

      // 2.5. Patrol user-added custom sites (DOM / Changelog / Readability / CSS selector / RSS)
      const activeCustomSites = (settings.customSites || []).filter(
        (s) => s.enabled && toOriginPattern(s.url)
      );

      for (const site of activeCustomSites) {
        if (!(await hasDataConsent())) break;
        if (!(await canReadPage(site.url))) {
          warnings.push(`${site.name}: サイトへのアクセス許可が必要です。`);
          continue;
        }
        const depth = resolvePatrolDepth('generic', site.patrolDepth, site.scrollSteps);
        if (site.extractionStrategy === 'rss') {
          try {
            updateJobProgress(`RSS取得中: ${site.name}...`);
            const rssRes = await fetch(site.url, DATA_CONSENT_REQUIRED ? { redirect: 'error' } : {});
            if (rssRes.ok) {
              const xml = await rssRes.text();
              const rssCandidates = parseGenericRssOrAtomXml(xml, site.name, site.url).slice(
                0,
                depth.maxItems
              );
              const saved = await ingestCandidates(rssCandidates);
              totalInserted += saved.inserted;
              if (depth.followOutboundLinks && depth.deepFetchLimit > 0) {
                for (const c of rssCandidates
                  .filter((x) => x.outboundUrls[0] && x.outboundUrls[0] !== site.url)
                  .slice(0, depth.deepFetchLimit)) {
                  deepFetchQueue.push({
                    candidate: c,
                    targetUrl: c.outboundUrls[0],
                    mode: 'outbound_enrich',
                  });
                }
              }
              broadcastEvent({ type: 'QUEUE_UPDATED' });
            } else {
              warnings.push(`${site.name}: RSS取得エラー (HTTP ${rssRes.status})`);
            }
          } catch (rssErr) {
            warnings.push(
              `${site.name}: RSS取得失敗 (${rssErr instanceof Error ? rssErr.message : String(rssErr)})`
            );
          }
          continue;
        }

        updateJobProgress(`カスタムサイト巡回中: ${site.name}...`);
        await chrome.tabs.update(patrolTabId, { url: site.url });
        await waitForTabReady(patrolTabId, 16000);
        await sleep(1600);

        const extracted = await extractFromTab(patrolTabId, depth.scrollSteps, {
          strategy: site.extractionStrategy,
          cssSelector: site.cssSelector,
          siteName: site.name,
        });

        if (extracted.blocked) {
          warnings.push(`${site.name}: ${extracted.blockMessage || 'スキップしました'}`);
          continue;
        }

        const limited = extracted.candidates.slice(0, depth.maxItems);
        const saved = await ingestCandidates(limited);
        totalInserted += saved.inserted;
        if (depth.followOutboundLinks && depth.deepFetchLimit > 0) {
          for (const c of limited
            .filter((x) => x.outboundUrls[0] && x.outboundUrls[0] !== site.url)
            .slice(0, depth.deepFetchLimit)) {
            deepFetchQueue.push({
              candidate: c,
              targetUrl: c.outboundUrls[0],
              mode: 'outbound_enrich',
            });
          }
        }
        broadcastEvent({ type: 'QUEUE_UPDATED' });
        await sleep(600);
      }

      // 3. Expand detail/article pages (overall safety cap: 16 pages per patrol)
      const dedupedDeep = Array.from(
        new Map(deepFetchQueue.map((task) => [task.targetUrl, task])).values()
      ).slice(0, 16);

      for (let i = 0; i < dedupedDeep.length; i++) {
        const task = dedupedDeep[i];
        if (DATA_CONSENT_REQUIRED && !(await canReadPage(task.targetUrl))) continue;
        const target = task.candidate;
        updateJobProgress(
          `記事本文を展開中 (${i + 1}/${dedupedDeep.length}): ${target.title.slice(0, 26)}…`
        );
        await chrome.tabs.update(patrolTabId, { url: task.targetUrl });
        await waitForTabReady(patrolTabId, 14000);
        await sleep(1100);

        const deepExtracted = await extractFromTab(patrolTabId, 0);
        if (!deepExtracted.blocked && deepExtracted.candidates.length > 0) {
          const first = deepExtracted.candidates[0];
          if (task.mode === 'outbound_enrich') {
            // Attach linked article body to the originating candidate (e.g. X post or RSS/custom item)
            await ingestCandidates([
              {
                ...target,
                content: `${target.content}\n\n【リンク先記事: ${first.title}】\n${first.content.slice(0, 1800)}`,
              },
            ]);
            continue;
          }
          if (
            target.source === 'yahoo_news' &&
            first.needsFullArticleFetch &&
            first.outboundUrls[0] &&
            (!DATA_CONSENT_REQUIRED || await canReadPage(first.outboundUrls[0]))
          ) {
            await chrome.tabs.update(patrolTabId, { url: first.outboundUrls[0] });
            await waitForTabReady(patrolTabId, 12000);
            await sleep(900);
            const fullYahoo = await extractFromTab(patrolTabId, 0);
            if (!fullYahoo.blocked && fullYahoo.candidates.length > 0) {
              await ingestCandidates(fullYahoo.candidates);
              continue;
            }
          }
          await ingestCandidates(deepExtracted.candidates);
        }
      }
    } finally {
      await chrome.tabs.remove(patrolTabId).catch(() => {});
    }
  }

  broadcastEvent({ type: 'QUEUE_UPDATED' });
  return { inserted: totalInserted, warnings };
}

async function patrolSingleCustomSite(site: CustomSiteConfig): Promise<{
  inserted: number;
  items: FeedItem[];
  warnings: string[];
}> {
  if (!(await canReadPage(site.url))) {
    throw new Error('巡回するサイトへのアクセスを許可してください。ストア版は HTTPS のみに対応します。');
  }
  const warnings: string[] = [];
  const depth = resolvePatrolDepth('generic', site.patrolDepth, site.scrollSteps);

  if (site.extractionStrategy === 'rss') {
    updateJobProgress(`RSS取得中: ${site.name}...`);
    const rssRes = await fetch(site.url, DATA_CONSENT_REQUIRED ? { redirect: 'error' } : {});
    if (!rssRes.ok) {
      throw new Error(`${site.name} のRSS取得に失敗しました (HTTP ${rssRes.status})`);
    }
    const xml = await rssRes.text();
    const candidates = parseGenericRssOrAtomXml(xml, site.name, site.url).slice(0, depth.maxItems);
    const saved = await ingestCandidates(candidates);
    broadcastEvent({ type: 'QUEUE_UPDATED' });
    return { inserted: saved.inserted, items: saved.items, warnings };
  }

  const patrolTab = await chrome.tabs.create({ url: site.url, active: false });
  const tabId = patrolTab.id;
  if (!tabId) {
    throw new Error('巡回タブを作成できませんでした。');
  }

  try {
    if (chrome.tabs.group && chrome.tabGroups?.update) {
      try {
        const groupId = await chrome.tabs.group({ tabIds: [tabId] });
        await chrome.tabGroups.update(groupId, {
          title: PATROL_GROUP_TITLE,
          color: 'orange',
          collapsed: false,
        });
      } catch {
        // Ignore
      }
    }

    updateJobProgress(`カスタムサイト取得中: ${site.name}...`);
    await waitForTabReady(tabId, 16000);
    await sleep(1500);

    const extracted = await extractFromTab(tabId, depth.scrollSteps, {
      strategy: site.extractionStrategy,
      cssSelector: site.cssSelector,
      siteName: site.name,
    });

    if (extracted.blocked) {
      warnings.push(`${site.name}: ${extracted.blockMessage || 'ブロック検知'}`);
      return { inserted: 0, items: [], warnings };
    }

    const limited = extracted.candidates.slice(0, depth.maxItems);
    const saved = await ingestCandidates(limited);
    broadcastEvent({ type: 'QUEUE_UPDATED' });
    return { inserted: saved.inserted, items: saved.items, warnings };
  } finally {
    await chrome.tabs.remove(tabId).catch(() => {});
  }
}

function getProviderLabels(settings: ExtensionSettings): {
  providerLabel: string;
  ttsEngineLabel: string;
} {
  const aiMap: Record<ExtensionSettings['aiMode'], string> = {
    gemini_api: `Gemini API (${settings.geminiModel})`,
    openai_api: `OpenAI API (${settings.openaiModel})`,
    web_chatgpt: 'ChatGPT Plus/Pro (Webセッション)',
    web_gemini: 'Gemini Pro/Ultra (Webセッション)',
  };

  const ttsMap: Record<ExtensionSettings['ttsMode'], string> = {
    gemini_tts: `Gemini TTS (${settings.geminiTtsModel || 'gemini-3.8-flash-tts'} / ${settings.hostAVoice} & ${settings.hostBVoice})`,
    openai_tts: `OpenAI TTS (${settings.openaiTtsModel || 'tts-1'})`,
    macos_speech: 'macOS Web Speech (ローカル日本語音声)',
  };

  return {
    providerLabel: aiMap[settings.aiMode],
    ttsEngineLabel: ttsMap[settings.ttsMode],
  };
}

async function loadRecentTopicDigests(limit = 8, maxDays = 7): Promise<RecentTopicDigest[]> {
  const cutoff = Date.now() - maxDays * 86_400_000;
  const recentEps = await db.episodes.orderBy('createdAt').reverse().limit(20).toArray();
  return recentEps
    .filter(
      (ep) =>
        ep.status === 'ready' &&
        !ep.id.startsWith('demo-') &&
        (Date.parse(ep.createdAt) || 0) >= cutoff &&
        ep.chapters.length > 0
    )
    .slice(0, limit)
    .map((ep) => ({
      episodeTitle: ep.title,
      createdAt: ep.createdAt,
      chapters: ep.chapters.map((c) => ({ title: c.title, summary: c.summary })),
      coveredUrls: ep.chapters.flatMap((c) => c.sourceItems.map((s) => s.url)),
    }));
}

async function generateEpisodeFromItems(
  explicitItems?: FeedItem[],
  overrides?: { durationMin?: number; durationMode?: 'fixed' | 'auto'; forceAutoPlay?: boolean }
): Promise<PodcastEpisode> {
  await requireDataConsent();
  const baseSettings = await getSettings();
  const settings: ExtensionSettings = {
    ...baseSettings,
    targetDurationMin: overrides?.durationMin ?? baseSettings.targetDurationMin,
    durationMode: overrides?.durationMode ?? baseSettings.durationMode,
  };
  const isExplicit = Boolean(explicitItems && explicitItems.length > 0);
  const rawQueueItems = isExplicit
    ? explicitItems!
    : await getUnreadQueue(Math.max(250, (settings.maxItemsPerPatrol || 24) * 8));

  if (rawQueueItems.length === 0) {
    throw new Error(
      '未読キューが空です。「巡回して番組作成」または「＋ 今のタブ」を実行してください。'
    );
  }

  const now = Date.now();
  const recentTopics = await loadRecentTopicDigests(8, 7);
  const filtered = filterFreshAndUniqueItems(rawQueueItems, recentTopics, {
    now,
    maxAgeHours: settings.radarWindowHours || 72,
    enforceFreshness: !isExplicit,
    focusTopics: settings.focusTopics,
  });

  // Mark dropped stale/duplicate queue items so they don't clog future patrols
  if (filtered.droppedStaleIds.length > 0) {
    await markItemsConsumed(filtered.droppedStaleIds, 'skipped-stale');
  }
  if (filtered.droppedDupIds.length > 0) {
    await markItemsConsumed(filtered.droppedDupIds, 'skipped-duplicate');
  }
  if (filtered.droppedStaleIds.length > 0 || filtered.droppedDupIds.length > 0) {
    broadcastEvent({ type: 'QUEUE_UPDATED' });
  }

  const queueItems = isExplicit
    ? filtered.kept.slice(0, 60)
    : filtered.kept.slice(0, settings.maxItemsPerPatrol || 24);
  if (queueItems.length === 0) {
    throw new Error(
      '過去番組と重複していない最新アイテムがありませんでした。新しく巡回してからお試しください。'
    );
  }

  const episodeId = `ep-${now}`;
  const nowIso = new Date(now).toISOString();
  const labels = getProviderLabels(settings);
  const promptOpts = { now, recentTopics };

  const placeholder: PodcastEpisode = {
    id: episodeId,
    title: '番組台本を構成中...',
    subtitle: `${queueItems.length}件の最新記事・SNSポストを整理しています`,
    createdAt: nowIso,
    updatedAt: nowIso,
    status: 'generating_script',
    statusDetail: `${labels.providerLabel} で2人掛け合い台本を作成中...`,
    providerLabel: labels.providerLabel,
    ttsEngineLabel: labels.ttsEngineLabel,
    chapters: [],
    totalDurationSec: 0,
    sourceCount: queueItems.length,
  };

  let effectiveTts = settings.ttsMode;
  if (effectiveTts === 'gemini_tts' && !settings.geminiApiKey.trim()) {
    effectiveTts = 'macos_speech';
  } else if (effectiveTts === 'openai_tts' && !settings.openaiApiKey.trim()) {
    effectiveTts = 'macos_speech';
  }
  const hasCloudTts = effectiveTts !== 'macos_speech';
  const estScriptSec = estimateScriptGenerationSec(
    queueItems.length,
    settings.targetDurationMin || 10
  );
  const initialChapterSec = defaultChapterTtsSec(effectiveTts);
  const scriptSnap = computeJobProgress('script', {
    hasCloudTts,
    estimatedScriptSec: estScriptSec,
    avgChapterTtsSec: initialChapterSec,
  });

  await db.episodes.put(placeholder);
  updateJobProgress(`${labels.providerLabel} で番組台本を作成中...`, scriptSnap);
  broadcastEvent({ type: 'EPISODES_UPDATED', episodeId });

  try {
    return await withPaidApiJobBudget('podcast-generate', MAX_PAID_CALLS_PER_JOB, async () => {
    let generated: { title: string; subtitle: string; chapters: PodcastEpisode['chapters'] };

    await requireDataConsent();
    if (settings.aiMode === 'gemini_api') {
      generated = await generateScriptWithGemini(queueItems, settings, promptOpts, {
        onProgress: (detail) => {
          updateJobProgress(`${labels.providerLabel}：${detail}`);
        },
      });
    } else if (settings.aiMode === 'openai_api') {
      generated = await generateScriptWithOpenAI(queueItems, settings, promptOpts);
    } else if (settings.aiMode === 'web_chatgpt') {
      generated = await generateScriptViaWebSession('chatgpt', queueItems, settings, promptOpts, (detail) => {
        updateJobProgress(`${labels.providerLabel} で番組台本を作成中... (${detail})`);
      });
    } else {
      generated = await generateScriptViaWebSession('gemini', queueItems, settings, promptOpts, (detail) => {
        updateJobProgress(`${labels.providerLabel} で番組台本を作成中... (${detail})`);
      });
    }

    const episodeWithScript: PodcastEpisode = {
      ...placeholder,
      title: generated.title,
      subtitle: generated.subtitle,
      updatedAt: new Date().toISOString(),
      chapters: generated.chapters,
      totalDurationSec: generated.chapters.reduce((s, c) => s + c.durationSec, 0),
      status: effectiveTts === 'macos_speech' ? 'ready' : 'synthesizing_audio',
      statusDetail:
        effectiveTts === 'macos_speech'
          ? undefined
          : `チャプター 1/${generated.chapters.length} の音声を合成中...`,
      ttsEngineLabel:
        effectiveTts === 'macos_speech'
          ? 'macOS Web Speech (ローカル日本語音声)'
          : labels.ttsEngineLabel,
    };

    await db.episodes.put(episodeWithScript);
    broadcastEvent({ type: 'EPISODES_UPDATED', episodeId });

    if (effectiveTts !== 'macos_speech') {
      let autoPlayTriggered = false;
      let totalTtsElapsedSec = 0;
      let completedTtsChapters = 0;
      let consecutiveTtsFailures = 0;

      for (let i = 0; i < episodeWithScript.chapters.length; i++) {
        await requireDataConsent();
        if (i > 0) {
          await sleep(600);
        }
        const ch = episodeWithScript.chapters[i];
        const avgSec =
          completedTtsChapters > 0
            ? totalTtsElapsedSec / completedTtsChapters
            : initialChapterSec;
        const ttsSnap = computeJobProgress('tts', {
          current: i,
          total: episodeWithScript.chapters.length,
          hasCloudTts: true,
          avgChapterTtsSec: avgSec,
        });
        const progressText = `チャプター ${i + 1}/${episodeWithScript.chapters.length}「${ch.title.slice(0, 20)}」を音声合成中...`;
        episodeWithScript.statusDetail = progressText;
        episodeWithScript.updatedAt = new Date().toISOString();
        updateJobProgress(progressText, ttsSnap);
        await db.episodes.put({ ...episodeWithScript });
        broadcastEvent({ type: 'EPISODES_UPDATED', episodeId });

        const chStart = Date.now();
        try {
          const audioRes =
            effectiveTts === 'gemini_tts'
              ? await synthesizeChapterWithGeminiTts(ch, settings, {
                  onProgress: (detail) => {
                    updateJobProgress(
                      `チャプター ${i + 1}/${episodeWithScript.chapters.length}：${detail}`
                    );
                  },
                })
              : await synthesizeChapterWithOpenAITts(ch, settings);

          totalTtsElapsedSec += Math.max(1, (Date.now() - chStart) / 1000);
          completedTtsChapters++;
          consecutiveTtsFailures = 0;

          await db.chapterAudio.put({
            chapterKey: makeChapterKey(episodeId, i),
            episodeId,
            chapterIndex: i,
            blob: audioRes.blob,
            mimeType: audioRes.mimeType,
            durationSec: audioRes.durationSec,
            createdAt: new Date().toISOString(),
          });

          episodeWithScript.chapters[i] = {
            ...ch,
            durationSec: audioRes.durationSec,
            hasAudioBlob: true,
          };
          episodeWithScript.totalDurationSec = episodeWithScript.chapters.reduce(
            (s, c) => s + c.durationSec,
            0
          );
          episodeWithScript.updatedAt = new Date().toISOString();
          await db.episodes.put({ ...episodeWithScript });
          broadcastEvent({ type: 'EPISODES_UPDATED', episodeId });

          const shouldAutoPlay = Boolean(overrides?.forceAutoPlay || !latestPlaybackState.isPlaying);
          if (i === 0 && !autoPlayTriggered && shouldAutoPlay) {
            autoPlayTriggered = true;
            await playEpisodeInOffscreen(episodeWithScript, 0, settings.playbackRate);
          }
        } catch (ttsErr) {
          consecutiveTtsFailures += 1;
          console.warn(`[agentCast] Chapter ${i} TTS fallback to Web Speech:`, ttsErr);
          if (isFatalPaidApiError(ttsErr) || consecutiveTtsFailures >= 2) {
            console.warn(
              `[agentCast Billing Guard] Halting remaining podcast TTS chapters at Ch.${i + 1} to protect API quota/billing.`
            );
            break;
          }
        }
      }

      episodeWithScript.status = 'ready';
      episodeWithScript.statusDetail = undefined;
      episodeWithScript.updatedAt = new Date().toISOString();
      await db.episodes.put({ ...episodeWithScript });
    } else if (overrides?.forceAutoPlay || !latestPlaybackState.isPlaying) {
      await playEpisodeInOffscreen(episodeWithScript, 0, settings.playbackRate);
    }

    updateJobProgress('番組が完成しました！', computeJobProgress('done'));
    await markItemsConsumed(
      queueItems.map((i) => i.id),
      episodeId
    );
    broadcastEvent({ type: 'EPISODES_UPDATED', episodeId });
    broadcastEvent({ type: 'QUEUE_UPDATED' });
    void triggerAutoPublishAfterGenerate(episodeId).catch((err) => {
      console.warn('[agentCast] Auto-publish after generate failed:', err);
    });
    return episodeWithScript;
    });
  } catch (err) {
    // Delete empty placeholder so "番組台本を構成中..." zombies never pile up in the episode picker
    await deleteEpisodeById(episodeId);
    throw err;
  }
}

async function resynthesizeEpisodeAudio(options: {
  episodeId: string;
  ttsMode: ExtensionSettings['ttsMode'];
  geminiTtsModel?: string;
  openaiTtsModel?: string;
  hostAVoice?: string;
  hostBVoice?: string;
  mode?: 'duplicate' | 'overwrite';
}): Promise<{ episode: PodcastEpisode; warnings: string[] }> {
  await requireDataConsent();
  const source = await db.episodes.get(options.episodeId);
  if (!source || source.chapters.length === 0) {
    throw new Error('再合成対象の番組または台本が見つかりませんでした。');
  }

  const baseSettings = await getSettings();
  const effectiveSettings: ExtensionSettings = {
    ...baseSettings,
    ttsMode: options.ttsMode,
    geminiTtsModel: options.geminiTtsModel?.trim() || baseSettings.geminiTtsModel,
    openaiTtsModel: options.openaiTtsModel?.trim() || baseSettings.openaiTtsModel,
    hostAVoice: options.hostAVoice?.trim() || baseSettings.hostAVoice,
    hostBVoice: options.hostBVoice?.trim() || baseSettings.hostBVoice,
  };

  if (effectiveSettings.ttsMode === 'gemini_tts' && !effectiveSettings.geminiApiKey.trim()) {
    throw new Error(
      'Gemini TTS 用の API キーが未設定です。「設定」タブでワンクリック連携してください。'
    );
  }
  if (effectiveSettings.ttsMode === 'openai_tts' && !effectiveSettings.openaiApiKey.trim()) {
    throw new Error(
      'OpenAI TTS 用の API キーが未設定です。「設定」タブでワンクリック連携してください。'
    );
  }

  const mode = options.mode ?? 'duplicate';
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const targetEpisodeId = mode === 'overwrite' ? source.id : `ep-${now}`;
  const labels = getProviderLabels(effectiveSettings);

  const clonedChapters = source.chapters.map((ch, idx) => ({
    ...ch,
    index: idx,
    turns: ch.turns.map((t) => ({ ...t })),
    sourceItems: ch.sourceItems.map((s) => ({ ...s })),
    hasAudioBlob: false,
  }));

  if (mode === 'overwrite' && effectiveSettings.ttsMode === 'macos_speech') {
    await db.chapterAudio.where('episodeId').equals(targetEpisodeId).delete();
  }

  activeResynthEpisodeId = targetEpisodeId;

  const workingEpisode: PodcastEpisode = {
    ...source,
    id: targetEpisodeId,
    createdAt: mode === 'overwrite' ? source.createdAt : nowIso,
    updatedAt: nowIso,
    chapters: clonedChapters,
    totalDurationSec: clonedChapters.reduce((s, c) => s + c.durationSec, 0),
    status: effectiveSettings.ttsMode === 'macos_speech' ? 'ready' : 'synthesizing_audio',
    statusDetail:
      effectiveSettings.ttsMode === 'macos_speech'
        ? undefined
        : `${labels.ttsEngineLabel} でチャプター 1/${clonedChapters.length} を再合成中...`,
    ttsEngineLabel: labels.ttsEngineLabel,
  };

  await db.episodes.put(workingEpisode);
  broadcastEvent({ type: 'EPISODES_UPDATED', episodeId: targetEpisodeId });

  const warnings: string[] = [];

  if (effectiveSettings.ttsMode !== 'macos_speech') {
    let successCount = 0;
    let firstError: string | null = null;
    let autoPlayTriggered = false;
    let consecutiveTtsFailures = 0;
    const overwrittenIndices = new Set<number>();

    await withPaidApiJobBudget('podcast-resynthesize', MAX_PAID_CALLS_PER_JOB, async () => {
    for (let i = 0; i < workingEpisode.chapters.length; i++) {
      await requireDataConsent();
      if (i > 0) {
        await sleep(600);
      }
      const ch = workingEpisode.chapters[i];
      const progressText = `${labels.ttsEngineLabel} でチャプター ${i + 1}/${workingEpisode.chapters.length}「${ch.title.slice(0, 20)}」を再合成中...`;
      workingEpisode.statusDetail = progressText;
      workingEpisode.updatedAt = new Date().toISOString();
      updateResynthProgress(progressText);
      await db.episodes.put({ ...workingEpisode });
      broadcastEvent({ type: 'EPISODES_UPDATED', episodeId: targetEpisodeId });

      try {
        const audioRes =
          effectiveSettings.ttsMode === 'gemini_tts'
            ? await synthesizeChapterWithGeminiTts(ch, effectiveSettings)
            : await synthesizeChapterWithOpenAITts(ch, effectiveSettings);

        await db.chapterAudio.put({
          chapterKey: makeChapterKey(targetEpisodeId, i),
          episodeId: targetEpisodeId,
          chapterIndex: i,
          blob: audioRes.blob,
          mimeType: audioRes.mimeType,
          durationSec: audioRes.durationSec,
          createdAt: new Date().toISOString(),
        });
        overwrittenIndices.add(i);

        workingEpisode.chapters[i] = {
          ...ch,
          durationSec: audioRes.durationSec,
          hasAudioBlob: true,
        };
        workingEpisode.totalDurationSec = workingEpisode.chapters.reduce(
          (s, c) => s + c.durationSec,
          0
        );
        workingEpisode.updatedAt = new Date().toISOString();
        await db.episodes.put({ ...workingEpisode });
        broadcastEvent({ type: 'EPISODES_UPDATED', episodeId: targetEpisodeId });
        successCount += 1;
        consecutiveTtsFailures = 0;

        if (i === 0 && !autoPlayTriggered && !latestPlaybackState.isPlaying) {
          autoPlayTriggered = true;
          await playEpisodeInOffscreen(workingEpisode, 0, effectiveSettings.playbackRate);
        }
      } catch (ttsErr) {
        consecutiveTtsFailures += 1;
        const msg = ttsErr instanceof Error ? ttsErr.message : String(ttsErr);
        if (!firstError) firstError = msg;
        warnings.push(`Ch.${i + 1}: ${msg}`);
        console.warn(`[agentCast] Resynthesize chapter ${i} failed:`, ttsErr);
        if (isFatalPaidApiError(ttsErr) || consecutiveTtsFailures >= 2) {
          warnings.push('課金・クォータ保護のため、残りのチャプターのAPI呼び出しを自動停止しました。');
          break;
        }
      }
    }
    });

    if (successCount === 0) {
      if (mode === 'duplicate') {
        await deleteEpisodeById(targetEpisodeId);
        broadcastEvent({ type: 'EPISODES_UPDATED' });
      } else {
        await db.episodes.put({
          ...source,
          updatedAt: new Date().toISOString(),
        });
        broadcastEvent({ type: 'EPISODES_UPDATED', episodeId: targetEpisodeId });
      }
      throw new Error(firstError || '音声の再合成に失敗しました。');
    }

    if (mode === 'overwrite') {
      for (let i = 0; i < workingEpisode.chapters.length; i++) {
        if (!overwrittenIndices.has(i)) {
          await db.chapterAudio.delete(makeChapterKey(targetEpisodeId, i));
        }
      }
    }

    workingEpisode.status = 'ready';
    workingEpisode.statusDetail = undefined;
    workingEpisode.updatedAt = new Date().toISOString();
    await db.episodes.put({ ...workingEpisode });
  } else if (!latestPlaybackState.isPlaying) {
    await playEpisodeInOffscreen(workingEpisode, 0, effectiveSettings.playbackRate);
  }

  broadcastEvent({ type: 'EPISODES_UPDATED', episodeId: targetEpisodeId });
  return { episode: workingEpisode, warnings };
}

async function patrolAndGenerateEpisode(
  sources?: SourceId[],
  opts?: { forceAutoPlay?: boolean }
): Promise<{
  warnings: string[];
}> {
  const patrolRes = await patrolSources(sources);
  const warnings = [...patrolRes.warnings];
  const settings = await getSettings();
  if (settings.radarIncludeInPatrol && !sources) {
    try {
      const radar = await runRadarCheck(radarDeps);
      warnings.push(...radar.warnings);
      await ingestRadarCandidates();
    } catch (err) {
      warnings.push(`動向レーダー: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  await generateEpisodeFromItems(undefined, { forceAutoPlay: opts?.forceAutoPlay });
  return { warnings };
}

// ---------------------------------------------------------------------------
// Follow radar + video digests (v0.4.0)
// ---------------------------------------------------------------------------

async function openGroupedPatrolTab(url: string): Promise<number> {
  if (DATA_CONSENT_REQUIRED && !(await canReadPage(url))) {
    throw new Error('巡回するサイトへのアクセスを許可してください。');
  }
  const tab = await chrome.tabs.create({ url, active: false });
  if (!tab.id) throw new Error('巡回タブを作成できませんでした。');
  if (chrome.tabs.group && chrome.tabGroups?.update) {
    try {
      const groupId = await chrome.tabs.group({ tabIds: [tab.id] });
      await chrome.tabGroups.update(groupId, {
        title: PATROL_GROUP_TITLE,
        color: 'orange',
        collapsed: false,
      });
    } catch {
      // Ignore (popup / incognito windows)
    }
  }
  return tab.id;
}

const radarDeps: RadarDeps = {
  updateJobProgress,
  broadcastEvent,
  openPatrolTab: openGroupedPatrolTab,
  waitForTabReady,
  extractFromTab: (tabId, scrollSteps) => extractFromTab(tabId, scrollSteps ?? 0),
};

async function ingestRadarCandidates(): Promise<FeedItem[]> {
  const targets = await db.watchTargets.toArray();
  const digests = new Map((await db.videoDigests.toArray()).map((d) => [d.videoId, d]));
  const candidates = buildRadarCandidates(targets, digests);
  if (candidates.length === 0) return [];
  const saved = await ingestCandidates(candidates);
  broadcastEvent({ type: 'QUEUE_UPDATED' });
  return saved.items;
}

function buildDigestLlmRunner(settings: ExtensionSettings): DigestLlmRunner | null {
  const hasGemini = Boolean(settings.geminiApiKey.trim());
  const hasOpenAI = Boolean(settings.openaiApiKey.trim());

  // Strictly obey aiMode: NEVER silently use a TTS-only Gemini/OpenAI API key for paid LLM/video calls
  // when the user configured Web Session mode (web_gemini / web_chatgpt).
  if (settings.aiMode === 'gemini_api') {
    if (!hasGemini) return null;
    return async (prompt, opts) => {
      await requireDataConsent();
      return generateTextWithGemini(
        prompt,
        settings,
        opts.useVideoInput && opts.videoUrl ? [{ fileData: { fileUri: opts.videoUrl } }] : []
      );
    };
  }

  if (settings.aiMode === 'openai_api') {
    if (!hasOpenAI) return null;
    return async (prompt) => {
      await requireDataConsent();
      return generateTextWithOpenAI(prompt, settings);
    };
  }

  if (__AGENTCAST_TARGET__ === 'main') {
    const provider = settings.aiMode === 'web_chatgpt' ? 'chatgpt' : 'gemini';
    return (prompt) => runPromptViaWebSession(provider, prompt);
  }
  return null;
}

function startVideoDigest(videoUrl: string, force = false): string {
  const videoId = extractYouTubeVideoId(videoUrl);
  if (!videoId) throw new Error('YouTube動画のURLではありません。');
  if (digestInProgress.has(videoId)) return videoId;

  digestInProgress.set(videoId, '準備中...');
  broadcastEvent({ type: 'VIDEO_DIGEST_PROGRESS', videoId, message: '準備中...' });

  void withServiceWorkerKeepAlive(async () => {
    try {
      if (!force) {
        const cached = await db.videoDigests.get(videoId);
        if (cached) {
          broadcastEvent({ type: 'VIDEO_DIGEST_UPDATED', videoId });
          return;
        }
      }
      const settings = await getSettings();
      if (DATA_CONSENT_REQUIRED && !(await canReadPage('https://www.youtube.com/'))) {
        throw new Error('YouTube へのアクセスを許可してください。');
      }
      const digest = await withPaidApiJobBudget('video-digest', 2, () =>
        summarizeYouTubeVideo(
          videoUrl,
          settings,
          buildDigestLlmRunner(settings),
          (message) => {
            digestInProgress.set(videoId, message);
            broadcastEvent({ type: 'VIDEO_DIGEST_PROGRESS', videoId, message });
          }
        )
      );
      await db.videoDigests.put(digest);
      broadcastEvent({ type: 'VIDEO_DIGEST_UPDATED', videoId });
    } catch (err) {
      broadcastEvent({
        type: 'VIDEO_DIGEST_UPDATED',
        videoId,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      digestInProgress.delete(videoId);
    }
  });

  return videoId;
}

async function playEpisodeInOffscreen(
  episode: PodcastEpisode,
  chapterIndex = 0,
  rate?: number
): Promise<void> {
  await ensureOffscreenDocument();
  const settings = await getSettings();
  await chrome.runtime.sendMessage({
    type: 'OFFSCREEN_PLAY_EPISODE',
    episode,
    chapterIndex,
    rate: rate ?? settings.playbackRate ?? 1.0,
  } satisfies RuntimeRequest);
}

const dataOperations = new Set<RuntimeRequest['type']>([
  'PASSIVE_CANDIDATES', 'CAPTURE_ACTIVE_TAB', 'CAPTURE_AND_GENERATE_ACTIVE_TAB',
  'LIST_TAB_GROUPS', 'PATROL_TAB_GROUP', 'PATROL_ALL_TABS', 'PATROL_SOURCES', 'GENERATE_EPISODE_FROM_QUEUE',
  'RESYNTHESIZE_EPISODE_AUDIO', 'PATROL_AND_GENERATE', 'UPDATE_SETTINGS', 'PATROL_CUSTOM_SITE', 'START_GEMINI_KEY_SETUP',
  'GEMINI_KEY_CAPTURED', 'VERIFY_GEMINI_KEY', 'START_OPENAI_KEY_SETUP', 'OPENAI_KEY_CAPTURED',
  'VERIFY_OPENAI_KEY', 'START_PUBLISH_JOB', 'AUTO_PUBLISH_EPISODE', 'CANCEL_PUBLISH_PIPELINE',
  'GET_PENDING_PUBLISH_JOB', 'GET_PENDING_PUBLISH_VIDEO_CHUNK', 'REPORT_PUBLISH_RESULT',
  'CLEAR_PENDING_PUBLISH_JOB', 'RADAR_CHECK', 'RADAR_IMPORT_YOUTUBE_SUBS',
  'RADAR_IMPORT_X_FOLLOWING', 'RADAR_ADD_TARGET', 'RADAR_GENERATE_EPISODE',
  'SUMMARIZE_YOUTUBE_VIDEO', 'SUMMARIZE_ACTIVE_YOUTUBE_TAB', 'ORGANIZE_GEMINI_NOTEBOOK',
  'LIST_READABLE_TABS', 'START_DEEP_DIVE_GENERATION', 'SAVE_DEEP_DIVE_SCENESCRIPT', 'SYNTHESIZE_DEEP_DIVE_AUDIO',
]);

chrome.runtime.onMessage.addListener((message: RuntimeRequest, sender, sendResponse) => {
  if (!DATA_CONSENT_REQUIRED || !dataOperations.has(message?.type)) {
    return handleRequest(message, sender, sendResponse);
  }
  void requireDataConsent()
    .then(() => handleRequest(message, sender, sendResponse))
    .catch((error: Error) => sendResponse({ ok: false, error: error.message }));
  return true;
});

function handleRequest(
  message: RuntimeRequest,
  sender: chrome.runtime.MessageSender,
  sendResponse: (response?: unknown) => void
): boolean {
  switch (message?.type) {
    case 'PASSIVE_CANDIDATES':
      void (async () => {
        const settings = await getSettings();
        if (!settings.passiveCaptureEnabled || (DATA_CONSENT_REQUIRED &&
            (!sender.url || !matchesPassiveSite(sender.url, settings.customSites) ||
             !(await canReadPage(sender.url))))) {
          sendResponse({ ok: true, skipped: true });
          return;
        }
        const res = await ingestCandidates(message.candidates);
        if (res.inserted > 0) {
          broadcastEvent({ type: 'QUEUE_UPDATED' });
        }
        sendResponse({ ok: true, inserted: res.inserted });
      })();
      return true;

    case 'CAPTURE_ACTIVE_TAB':
      void captureActiveTab()
        .then((res) => sendResponse({ ok: true, ...res }))
        .catch((err: unknown) =>
          sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) })
        );
      return true;

    case 'CAPTURE_AND_GENERATE_ACTIVE_TAB':
      if (isJobRunning) {
        sendResponse({ ok: false, error: '現在別の番組生成が実行中です。完了までお待ちください。' });
        return false;
      }
      sendResponse({ ok: true, started: true });
      void runBackgroundJob('現在のタブを読み取り中...', async () => {
        const captured = await captureActiveTab();
        if (captured.warning) {
          throw new Error(captured.warning);
        }
        if (captured.items.length === 0) {
          throw new Error('このページから読み取れる記事・リリース情報が見つかりませんでした。');
        }
        await generateEpisodeFromItems(captured.items);
      });
      return false;

    case 'LIST_TAB_GROUPS':
      void listUserTabGroups()
        .then((groups) => sendResponse({ ok: true, groups }))
        .catch((err: unknown) =>
          sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) })
        );
      return true;

    case 'PATROL_TAB_GROUP':
      if (isJobRunning) {
        sendResponse({ ok: false, error: '現在別の巡回・番組生成が実行中です。' });
        return false;
      }
      sendResponse({ ok: true, started: true });
      void runBackgroundJob(
        message.generateAfter !== false
          ? '選択したタブグループを取り込んで番組を作成中...'
          : '選択したタブグループを巡回中...',
        async () => {
          const res = await patrolTabGroup(message.groupId);
          if (message.generateAfter !== false) {
            if (res.items.length === 0) {
              throw new Error('選択したタブグループから読み取れる記事・情報が見つかりませんでした。');
            }
            await generateEpisodeFromItems(res.items);
          }
          return { warnings: res.warnings };
        }
      );
      return false;

    case 'PATROL_ALL_TABS':
      if (isJobRunning) {
        sendResponse({ ok: false, error: '現在別の巡回・番組生成が実行中です。' });
        return false;
      }
      sendResponse({ ok: true, started: true });
      void runBackgroundJob(
        message.generateAfter
          ? '開いている全タブを取り込んで番組を作成中...'
          : '開いている全タブをキューへ取り込み中...',
        async () => {
          const res = await patrolAllTabs();
          if (message.generateAfter) {
            if (res.items.length === 0) {
              throw new Error('開いているタブから読み取れる記事・情報が見つかりませんでした。');
            }
            await generateEpisodeFromItems(res.items);
          }
          return { warnings: res.warnings };
        }
      );
      return false;

    case 'PATROL_SOURCES':
      if (isJobRunning) {
        sendResponse({ ok: false, error: '現在別の巡回が実行中です。' });
        return false;
      }
      sendResponse({ ok: true, started: true });
      void runBackgroundJob('有効な巡回ソースを巡回してキューへ追加中...', async () => {
        const res = await patrolSources(message.sources);
        const warnings = [...res.warnings];
        const settings = await getSettings();
        if (!message.sources && settings.radarIncludeInPatrol) {
          try {
            const radar = await runRadarCheck(radarDeps);
            warnings.push(...radar.warnings);
            await ingestRadarCandidates();
          } catch (err) {
            warnings.push(`フォロー動向: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        return { warnings };
      });
      return false;

    case 'GENERATE_EPISODE_FROM_QUEUE':
      if (isJobRunning) {
        sendResponse({ ok: false, error: '現在別の番組生成が実行中です。' });
        return false;
      }
      if (Array.isArray(message.itemIds) && message.itemIds.length === 0) {
        sendResponse({ ok: false, error: '番組に含める素材を1件以上選択してください。' });
        return false;
      }
      sendResponse({ ok: true, started: true });
      void runBackgroundJob('キューの素材から番組台本を構成中...', async () => {
        let explicit: FeedItem[] | undefined;
        if (Array.isArray(message.itemIds)) {
          const picked = (await db.feedItems.bulkGet(message.itemIds)).filter(
            (i): i is FeedItem => Boolean(i)
          );
          if (picked.length === 0) {
            throw new Error('選択された素材が見つかりませんでした。キューを更新して再度お試しください。');
          }
          explicit = picked;
        }
        await generateEpisodeFromItems(explicit, {
          durationMin: message.durationMin,
          durationMode: message.durationMode,
        });
      });
      return false;

    case 'RESYNTHESIZE_EPISODE_AUDIO':
      if (isResynthRunning) {
        sendResponse({ ok: false, error: '現在別の音声再合成が実行中です。' });
        return false;
      }
      sendResponse({ ok: true, started: true });
      void runResynthJob('同じ台本で別TTSの音声を再作成中...', async () => {
        const res = await resynthesizeEpisodeAudio({
          episodeId: message.episodeId,
          ttsMode: message.ttsMode,
          geminiTtsModel: message.geminiTtsModel,
          openaiTtsModel: message.openaiTtsModel,
          hostAVoice: message.hostAVoice,
          hostBVoice: message.hostBVoice,
          mode: message.mode,
        });
        return { warnings: res.warnings };
      });
      return false;

    case 'PATROL_AND_GENERATE':
      if (isJobRunning) {
        sendResponse({ ok: false, error: '現在別の巡回・番組生成が実行中です。' });
        return false;
      }
      sendResponse({ ok: true, started: true });
      void runBackgroundJob('ソースを巡回して番組を作成しています…', async () => {
        return patrolAndGenerateEpisode(message.sources, {
          forceAutoPlay: message.autoPlay !== false,
        });
      });
      return false;

    case 'GET_JOB_STATUS':
      if (!isJobRunning) {
        setActionBadge('');
      }
      sendResponse({
        ok: true,
        isJobRunning,
        message: currentJobMessage,
        progressPercent: currentJobProgress,
        jobStartedAt: currentJobStartedAt,
        estimatedRemainingSec: currentJobEstimatedRemainingSec,
        lastError: lastJobError,
        isResynthRunning,
        resynthMessage: currentResynthMessage,
      });
      return false;

    case 'DELETE_EPISODE':
      void deleteEpisodeById(message.episodeId).then(() => sendResponse({ ok: true }));
      return true;

    case 'CLEANUP_STALE_EPISODES':
      void cleanupStaleEpisodes(true).then((removed) => sendResponse({ ok: true, removed }));
      return true;

    case 'CREATE_DEMO_EPISODE':
      void (async () => {
        const settings = await getSettings();
        const demo = createDemoEpisode(settings);
        await db.episodes.put(demo);
        broadcastEvent({ type: 'EPISODES_UPDATED', episodeId: demo.id });
        await playEpisodeInOffscreen(demo, 0, settings.playbackRate);
        sendResponse({ ok: true, episode: demo });
      })();
      return true;

    case 'PLAY_EPISODE':
      void (async () => {
        const ep = await db.episodes.get(message.episodeId);
        if (!ep) {
          sendResponse({ ok: false, error: 'エピソードが見つかりません' });
          return;
        }
        await playEpisodeInOffscreen(ep, message.chapterIndex ?? 0);
        sendResponse({ ok: true });
      })();
      return true;

    case 'TOGGLE_PLAY_PAUSE':
      void (async () => {
        await ensureOffscreenDocument();
        const res = await chrome.runtime.sendMessage({
          type: 'OFFSCREEN_TOGGLE_PLAY_PAUSE',
        } satisfies RuntimeRequest);
        sendResponse(res);
      })();
      return true;

    case 'SKIP_CHAPTER':
      void (async () => {
        await ensureOffscreenDocument();
        const res = await chrome.runtime.sendMessage({
          type: 'OFFSCREEN_SKIP_CHAPTER',
          delta: message.delta,
        } satisfies RuntimeRequest);
        sendResponse(res);
      })();
      return true;

    case 'SEEK_RELATIVE':
      void (async () => {
        await ensureOffscreenDocument();
        const res = await chrome.runtime.sendMessage({
          type: 'OFFSCREEN_SEEK_RELATIVE',
          deltaSec: message.deltaSec,
        } satisfies RuntimeRequest);
        sendResponse(res);
      })();
      return true;

    case 'SET_PLAYBACK_RATE':
      void (async () => {
        await saveSettings({ playbackRate: message.rate });
        await ensureOffscreenDocument();
        const res = await chrome.runtime.sendMessage({
          type: 'OFFSCREEN_SET_RATE',
          rate: message.rate,
        } satisfies RuntimeRequest);
        sendResponse(res);
      })();
      return true;

    case 'GET_PLAYBACK_STATE':
      sendResponse({ ok: true, state: latestPlaybackState });
      return false;

    case 'OFFSCREEN_STATE_PUSH':
      latestPlaybackState = message.state;
      broadcastEvent({ type: 'PLAYBACK_STATE_UPDATED', state: latestPlaybackState });
      sendResponse({ ok: true });
      return false;

    case 'GET_DEV_BUILD_STATUS':
      sendResponse({ ok: true, status: getDevBuildStatus() });
      return false;

    case 'TRIGGER_DEV_RELOAD_NOW':
      sendResponse({ ok: true });
      setTimeout(() => chrome.runtime.reload(), 120);
      return false;

    case 'UPDATE_SETTINGS':
      void (async () => {
        const updated = await saveSettings(message.settings);
        if (message.settings.sidePanelScope) {
          await applySidePanelScope(updated.sidePanelScope || 'window', sender.tab?.id);
        }
        await syncDailyAlarm();
        sendResponse({ ok: true, settings: updated });
      })().catch((error: Error) => sendResponse({ ok: false, error: error.message }));
      return true;

    case 'PATROL_CUSTOM_SITE':
      if (isJobRunning) {
        sendResponse({ ok: false, error: '現在別の巡回・番組生成が実行中です。' });
        return false;
      }
      sendResponse({ ok: true, started: true });
      void runBackgroundJob('カスタムサイトを読み取り中...', async () => {
        const settings = await getSettings();
        const site = (settings.customSites || []).find((s) => s.id === message.siteId);
        if (!site) throw new Error('指定されたカスタムサイトが見つかりません。');
        const res = await patrolSingleCustomSite(site);
        if (message.generateAfter && res.items.length > 0) {
          await generateEpisodeFromItems(res.items);
        }
        return { warnings: res.warnings };
      });
      return false;

    case 'START_GEMINI_KEY_SETUP':
      void startGeminiKeySetup()
        .then((tabId) => sendResponse({ ok: true, tabId }))
        .catch((err: unknown) =>
          sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) })
        );
      return true;

    case 'GEMINI_KEY_CAPTURED':
      if (!sender.url?.startsWith('https://aistudio.google.com/')) {
        sendResponse({ ok: false, error: 'AI Studio からキーを取得してください。' });
        return false;
      }
      void (async () => {
        const key = (message.apiKey || '').trim();
        const verify = await verifyGeminiApiKey(key);
        if (!verify.valid) {
          sendResponse({ ok: false, error: verify.message });
          return;
        }
        await saveSettings({
          geminiApiKey: key,
          ttsMode: 'gemini_tts',
        });
        broadcastEvent({
          type: 'GEMINI_KEY_SETUP_DONE',
          valid: true,
          message: verify.message,
        });
        sendResponse({ ok: true, message: verify.message });
      })().catch((error: Error) => sendResponse({ ok: false, error: error.message }));
      return true;

    case 'VERIFY_GEMINI_KEY':
      void (async () => {
        const key = (message.apiKey ?? (await getSettings()).geminiApiKey).trim();
        const result = await verifyGeminiApiKey(key);
        sendResponse({ ok: result.valid, message: result.message });
      })().catch((error: Error) => sendResponse({ ok: false, error: error.message }));
      return true;

    case 'START_OPENAI_KEY_SETUP':
      void startOpenAiKeySetup()
        .then((tabId) => sendResponse({ ok: true, tabId }))
        .catch((err: unknown) =>
          sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) })
        );
      return true;

    case 'OPENAI_KEY_CAPTURED':
      if (!sender.url?.startsWith('https://platform.openai.com/')) {
        sendResponse({ ok: false, error: 'OpenAI Platform からキーを取得してください。' });
        return false;
      }
      void (async () => {
        const key = (message.apiKey || '').trim();
        const verify = await verifyOpenAiApiKey(key);
        if (!verify.valid) {
          sendResponse({ ok: false, error: verify.message });
          return;
        }
        await saveSettings({
          openaiApiKey: key,
          ttsMode: 'openai_tts',
        });
        broadcastEvent({
          type: 'OPENAI_KEY_SETUP_DONE',
          valid: true,
          message: verify.message,
        });
        sendResponse({ ok: true, message: verify.message });
      })().catch((error: Error) => sendResponse({ ok: false, error: error.message }));
      return true;

    case 'VERIFY_OPENAI_KEY':
      void (async () => {
        const key = (message.apiKey ?? (await getSettings()).openaiApiKey).trim();
        const result = await verifyOpenAiApiKey(key);
        sendResponse({ ok: result.valid, message: result.message });
      })().catch((error: Error) => sendResponse({ ok: false, error: error.message }));
      return true;

    case 'START_PUBLISH_JOB':
      void startPublishJob(message.job)
        .then((tabId) => sendResponse({ ok: true, tabId }))
        .catch((err: unknown) =>
          sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) })
        );
      return true;

    case 'AUTO_PUBLISH_EPISODE':
      void startAutoPublishPipeline(message.episodeId, message.platforms, message.autoSubmit)
        .then((status) => sendResponse({ ok: true, status }))
        .catch((err: unknown) =>
          sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) })
        );
      return true;

    case 'CANCEL_PUBLISH_PIPELINE':
      cancelPublishPipeline('自動投稿パイプラインを中止しました。');
      sendResponse({ ok: true, status: { ...publishPipeline } });
      return false;

    case 'GET_PUBLISH_STATUS':
      sendResponse({ ok: true, status: { ...publishPipeline } });
      return false;

    case 'GET_PENDING_PUBLISH_JOB':
      sendResponse({ ok: true, job: isPublishTarget(sender) ? pendingPublishJob : null });
      return false;

    case 'GET_PENDING_PUBLISH_VIDEO_CHUNK':
      void (async () => {
        const expectedMediaId = pendingPublishJob?.mediaJobId || pendingPublishJob?.id;
        if (
          !isPublishTarget(sender) ||
          !pendingPublishJob ||
          (pendingPublishJob.id !== message.jobId && expectedMediaId !== message.jobId)
        ) {
          sendResponse({ ok: false, error: '公開動画データが見つかりません。' });
          return;
        }
        if (!pendingPublishVideoBlob) {
          const media = await getPublishMedia(expectedMediaId || message.jobId);
          pendingPublishVideoBlob = media?.blob ?? null;
        }
        if (!pendingPublishVideoBlob) {
          sendResponse({ ok: false, error: '公開動画データの読み込みに失敗しました。' });
          return;
        }
        const chunk = await readBlobChunkAsBase64(
          pendingPublishVideoBlob,
          message.offset,
          message.length
        );
        sendResponse({ ok: true, ...chunk });
      })().catch((err: unknown) =>
        sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) })
      );
      return true;

    case 'REPORT_PUBLISH_RESULT':
      if (!isPublishTarget(sender)) {
        sendResponse({ ok: false, error: '公開結果の送信元が無効です。' });
        return false;
      }
      void handlePublishResult(message)
        .then(() => sendResponse({ ok: true }))
        .catch((err: unknown) =>
          sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) })
        );
      return true;

    case 'CLEAR_PENDING_PUBLISH_JOB':
      if (isPublishTarget(sender)) {
        const jobId = pendingPublishJob?.mediaJobId || pendingPublishJob?.id;
        pendingPublishJob = null;
        pendingPublishTabId = undefined;
        pendingPublishVideoBlob = null;
        if (jobId && publishPipeline.remainingPlatforms.length === 0) {
          void clearPublishMedia(jobId).catch(() => {});
        }
      }
      sendResponse({ ok: true });
      return false;

    case 'RADAR_CHECK':
      if (isJobRunning) {
        sendResponse({ ok: false, error: '現在別の巡回・番組生成が実行中です。' });
        return false;
      }
      sendResponse({ ok: true, started: true });
      void runBackgroundJob('登録チャンネル・フォロー動向をチェック中...', async () => {
        const res = await runRadarCheck(radarDeps, { platforms: message.platforms });
        broadcastEvent({ type: 'RADAR_CHECK_DONE', ...res });
        return { warnings: res.warnings };
      });
      return false;

    case 'RADAR_IMPORT_YOUTUBE_SUBS':
      if (isJobRunning) {
        sendResponse({ ok: false, error: '現在別の巡回・番組生成が実行中です。' });
        return false;
      }
      sendResponse({ ok: true, started: true });
      void runBackgroundJob('YouTube 登録チャンネルを取り込み中...', async () => {
        const res = await importYouTubeSubscriptions(radarDeps);
        broadcastEvent({
          type: 'RADAR_IMPORT_DONE',
          message: `YouTube 登録チャンネル ${res.total} 件中 ${res.added} 件を追加しました。`,
        });
      });
      return false;

    case 'RADAR_IMPORT_X_FOLLOWING':
      if (isJobRunning) {
        sendResponse({ ok: false, error: '現在別の巡回・番組生成が実行中です。' });
        return false;
      }
      sendResponse({ ok: true, started: true });
      void runBackgroundJob('X のフォロー一覧を取り込み中...', async () => {
        const res = await importXFollowing(radarDeps, message.maxCount ?? 300);
        broadcastEvent({
          type: 'RADAR_IMPORT_DONE',
          message: `@${res.handle} のフォロー ${res.total} 件中 ${res.added} 件を追加しました（X は初期状態でOFF。監視したい人だけONにしてください）。`,
        });
      });
      return false;

    case 'RADAR_ADD_TARGET':
      void addWatchTarget(message.platform, message.input, message.name)
        .then((target) => {
          broadcastEvent({ type: 'RADAR_UPDATED' });
          sendResponse({ ok: true, target });
        })
        .catch((err: unknown) =>
          sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) })
        );
      return true;

    case 'RADAR_GENERATE_EPISODE':
      if (isJobRunning) {
        sendResponse({ ok: false, error: '現在別の巡回・番組生成が実行中です。' });
        return false;
      }
      sendResponse({ ok: true, started: true });
      void runBackgroundJob('フォロー動向から番組を編成中...', async () => {
        const warnings: string[] = [];
        if (message.checkFirst) {
          const res = await runRadarCheck(radarDeps);
          warnings.push(...res.warnings);
        }
        const items = await ingestRadarCandidates();
        if (items.length === 0) {
          throw new Error('動向データがありません。先に「動向をチェック」を実行してください。');
        }
        await generateEpisodeFromItems(items);
        return { warnings };
      });
      return false;

    case 'SUMMARIZE_YOUTUBE_VIDEO':
      try {
        const videoId = startVideoDigest(message.videoUrl, message.force);
        sendResponse({ ok: true, videoId });
      } catch (err) {
        sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return false;

    case 'SUMMARIZE_ACTIVE_YOUTUBE_TAB':
      void (async () => {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (!tab?.url || !extractYouTubeVideoId(tab.url)) {
          sendResponse({ ok: false, error: '現在のタブで YouTube 動画を開いてから実行してください。' });
          return;
        }
        const videoId = startVideoDigest(tab.url, true);
        sendResponse({ ok: true, videoId, url: tab.url });
      })();
      return true;

    case 'GET_DIGEST_PROGRESS':
      sendResponse({ ok: true, progress: Object.fromEntries(digestInProgress) });
      return false;

    case 'GEMINI_NOTEBOOK_ORGANIZE_PROGRESS':
      if (isJobRunning && message.stage) {
        currentJobMessage = message.stage;
        broadcastEvent({
          type: 'JOB_STATUS',
          running: true,
          message: currentJobMessage,
          error: '',
        });
      }
      sendResponse({ ok: true });
      return false;

    case 'ORGANIZE_GEMINI_NOTEBOOK':
      if (isJobRunning) {
        sendResponse({ ok: false, error: '現在別の巡回・番組生成または整理が実行中です。' });
        return false;
      }
      void (async () => {
        const notebookName = (message.notebookName || AGENTCAST_NOTEBOOK_NAME).trim() || AGENTCAST_NOTEBOOK_NAME;
        isJobRunning = true;
        currentJobMessage = `Gemini「${notebookName}」ノートブックの整理を開始しています...`;
        lastJobError = '';
        broadcastEvent({
          type: 'JOB_STATUS',
          running: true,
          message: currentJobMessage,
          error: '',
        });
        try {
          const result = await organizePastGeminiScriptsToNotebook(notebookName);
          sendResponse({ ok: true, result });
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          lastJobError = errMsg;
          sendResponse({ ok: false, error: errMsg });
        } finally {
          isJobRunning = false;
          currentJobMessage = '';
          broadcastEvent({
            type: 'JOB_STATUS',
            running: false,
            message: '',
            error: lastJobError,
          });
        }
      })();
      return true;

    case 'OPEN_DEEP_DIVE_TAB':
      void openOrFocusDeepDiveTab({
        episodeId: message.episodeId,
        seedTabId: message.seedTabId,
        keyword: message.keyword,
      })
        .then((tabId) => sendResponse({ ok: true, tabId }))
        .catch((err: unknown) =>
          sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) })
        );
      return true;

    case 'LIST_READABLE_TABS':
      void listReadableBrowserTabs()
        .then((tabs) => sendResponse({ ok: true, tabs }))
        .catch((err: unknown) =>
          sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) })
        );
      return true;

    case 'GET_DEEP_DIVE_JOB_STATUS':
      sendResponse({
        ok: true,
        isRunning: isDeepDiveRunning,
        message: currentDeepDiveMessage,
        progressPercent: currentDeepDiveProgress,
        lastError: lastDeepDiveError,
      });
      return false;

    case 'CREATE_DEMO_DEEP_DIVE':
      void createDemoDeepDiveEpisode()
        .then((res) => sendResponse({ ok: true, ...res }))
        .catch((err: unknown) =>
          sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) })
        );
      return true;

    case 'SAVE_DEEP_DIVE_SCENESCRIPT':
      void saveEditedDeepDiveSceneScript(message.episodeId, message.sceneScript)
        .then((res) => sendResponse({ ok: true, ...res }))
        .catch((err: unknown) =>
          sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) })
        );
      return true;

    case 'START_DEEP_DIVE_GENERATION':
      if (isDeepDiveRunning || isJobRunning) {
        sendResponse({
          ok: false,
          error: '現在別の生成ジョブが実行中です。完了までお待ちください。',
        });
        return false;
      }
      if (!message.keyword || !message.keyword.trim()) {
        sendResponse({ ok: false, error: '調査キーワードを入力してください。' });
        return false;
      }
      sendResponse({ ok: true, started: true });
      void runDeepDiveBackgroundJob({
        keyword: message.keyword.trim(),
        focusAngle: message.focusAngle?.trim(),
        seedTabId: message.seedTabId,
      });
      return false;

    case 'SYNTHESIZE_DEEP_DIVE_AUDIO':
      if (isDeepDiveRunning || isJobRunning || isResynthRunning) {
        sendResponse({
          ok: false,
          error: '現在別の生成・音声合成ジョブが実行中です。完了までお待ちください。',
        });
        return false;
      }
      if (!message.episodeId || !message.episodeId.trim()) {
        sendResponse({ ok: false, error: '対象の Deep Dive エピソードIDが指定されていません。' });
        return false;
      }
      sendResponse({ ok: true, started: true });
      void runDeepDiveAudioSynthesisJob(message.episodeId.trim());
      return false;

    default:
      return false;
  }
}

let pendingPublishJob: PendingPublishJob | null = null;
let pendingPublishTabId: number | undefined;
let pendingPublishVideoBlob: Blob | null = null;

interface InternalPublishPipeline extends PublishPipelineStatus {
  autoSubmit: boolean;
  isYtToXAutoLink: boolean;
  mediaJobId?: string;
  fileName?: string;
  videoSizeBytes?: number;
  hasVideo: boolean;
}

const publishPipeline: InternalPublishPipeline = {
  running: false,
  episodeId: null,
  currentPlatform: null,
  remainingPlatforms: [],
  message: '',
  error: '',
  autoSubmit: true,
  isYtToXAutoLink: false,
  hasVideo: false,
};

function broadcastPublishStatus(): void {
  const status: PublishPipelineStatus = {
    running: publishPipeline.running,
    episodeId: publishPipeline.episodeId,
    currentPlatform: publishPipeline.currentPlatform,
    remainingPlatforms: [...publishPipeline.remainingPlatforms],
    message: publishPipeline.message,
    error: publishPipeline.error,
    youtubeUrl: publishPipeline.youtubeUrl,
    xUrl: publishPipeline.xUrl,
  };
  broadcastEvent({ type: 'PUBLISH_STATUS', status });
}

function resetPublishPipeline(message = '', error = ''): void {
  const mediaToClear = publishPipeline.mediaJobId;
  publishPipeline.running = false;
  publishPipeline.currentPlatform = null;
  publishPipeline.remainingPlatforms = [];
  publishPipeline.message = message;
  publishPipeline.error = error;
  publishPipeline.isYtToXAutoLink = false;
  publishPipeline.mediaJobId = undefined;
  publishPipeline.fileName = undefined;
  publishPipeline.videoSizeBytes = undefined;
  publishPipeline.hasVideo = false;
  if (mediaToClear && (!pendingPublishJob || pendingPublishJob.mediaJobId === mediaToClear)) {
    void clearPublishMedia(mediaToClear).catch(() => {});
  }
  broadcastPublishStatus();
}

function cancelPublishPipeline(reason: string): void {
  const mediaToClear = publishPipeline.mediaJobId || pendingPublishJob?.mediaJobId || pendingPublishJob?.id;
  pendingPublishJob = null;
  pendingPublishTabId = undefined;
  pendingPublishVideoBlob = null;
  publishPipeline.running = false;
  publishPipeline.currentPlatform = null;
  publishPipeline.remainingPlatforms = [];
  publishPipeline.message = reason;
  publishPipeline.error = '';
  publishPipeline.isYtToXAutoLink = false;
  publishPipeline.mediaJobId = undefined;
  publishPipeline.fileName = undefined;
  publishPipeline.videoSizeBytes = undefined;
  publishPipeline.hasVideo = false;
  if (mediaToClear) {
    void clearPublishMedia(mediaToClear).catch(() => {});
  }
  broadcastPublishStatus();
}

async function renderEpisodeMp4InOffscreen(
  episodeId: string,
  mediaJobId: string
): Promise<{ hasVideo: boolean; fileName?: string; videoSizeBytes?: number }> {
  await ensureOffscreenDocument();
  const res = (await chrome.runtime.sendMessage({
    type: 'OFFSCREEN_RENDER_MP4',
    episodeId,
    jobId: mediaJobId,
  } satisfies RuntimeRequest)) as {
    ok?: boolean;
    error?: string;
    hasVideo?: boolean;
    fileName?: string;
    videoSizeBytes?: number;
  };
  if (!res?.ok) {
    throw new Error(res?.error || 'バックグラウンドでの MP4 動画生成に失敗しました。');
  }
  return {
    hasVideo: Boolean(res.hasVideo),
    fileName: res.fileName,
    videoSizeBytes: res.videoSizeBytes,
  };
}

async function renderEpisodeThumbnailInOffscreen(
  episodeId: string
): Promise<{ thumbnailBase64: string; fileName: string; mimeType: string } | null> {
  await ensureOffscreenDocument();
  const res = (await chrome.runtime.sendMessage({
    type: 'OFFSCREEN_RENDER_THUMBNAIL',
    episodeId,
  } satisfies RuntimeRequest)) as {
    ok?: boolean;
    error?: string;
    thumbnailBase64?: string;
    fileName?: string;
    mimeType?: string;
  };
  if (!res?.ok || !res.thumbnailBase64) {
    throw new Error(res?.error || 'サムネイル画像の生成に失敗しました。');
  }
  return {
    thumbnailBase64: res.thumbnailBase64,
    fileName: res.fileName || 'thumbnail.png',
    mimeType: res.mimeType || 'image/png',
  };
}

async function launchPublishPlatformStep(platform: 'youtube' | 'x'): Promise<void> {
  const episodeId = publishPipeline.episodeId;
  if (!episodeId) {
    throw new Error('公開対象のエピソードが指定されていません。');
  }
  const episode = await db.episodes.get(episodeId);
  if (!episode) {
    throw new Error('公開対象のエピソードが見つかりませんでした。');
  }
  const settings = await getSettings();
  const jobId = `pub-${platform}-${Date.now()}`;

  publishPipeline.currentPlatform = platform;
  publishPipeline.error = '';

  if (platform === 'youtube') {
    const targetUrl = buildYouTubeStudioUploadUrl(settings.publish.youtubeChannelIdOrUrl);
    const ytMeta = buildYouTubeMetadata(episode, settings.publish);
    const ddRecord =
      episode.episodeKind === 'deep_dive' ? await db.deepDiveScripts.get(episodeId) : undefined;
    const ytDescription = ddRecord
      ? [
          buildDeepDiveYoutubeDescription(ddRecord.sceneScript),
          (settings.publish.youtubeHashtags || '').trim(),
        ]
          .filter(Boolean)
          .join('\n\n')
          .slice(0, 4900)
      : ytMeta.description;
    const targetPlaylist =
      episode.episodeKind === 'deep_dive'
        ? (
            settings.publish.youtubeDeepDivePlaylistName ||
            settings.publish.youtubePodcastName ||
            ''
          ).trim() || undefined
        : (settings.publish.youtubePodcastName || '').trim() || undefined;
    publishPipeline.message = 'YouTube Studio を開いて自動公開を開始しています...';
    broadcastPublishStatus();

    const job: PendingPublishJob = {
      id: jobId,
      episodeId,
      mediaJobId: publishPipeline.mediaJobId,
      platform: 'youtube',
      targetUrl,
      title: ytMeta.title,
      description: ytDescription,
      postText: '',
      threadReplyText: '',
      visibility: settings.publish.youtubeDefaultVisibility,
      channelName: settings.publish.youtubeChannelName,
      podcastPlaylistName: targetPlaylist,
      autoSubmit: publishPipeline.autoSubmit,
      fileName: publishPipeline.fileName,
      mimeType: 'video/mp4',
      hasVideo: publishPipeline.hasVideo,
      videoSizeBytes: publishPipeline.videoSizeBytes,
      createdAt: Date.now(),
    };
    await startPublishJob(job);
    return;
  }

  // X.com step (incorporates YouTube URL if available)
  const ytUrl = publishPipeline.youtubeUrl || episode.publishedYouTubeUrl;
  const xPayload = buildXPostPayload(episode, settings.publish, { youtubeUrl: ytUrl });
  const twoStepMode = isXTwoStepReplyMode(settings.publish);
  const attachThumbnail = shouldAttachThumbnailToXPost(settings.publish);
  const targetUrl = `https://x.com/compose/post?text=${encodeURIComponent(xPayload.postText)}`;
  const attachVideo = shouldAttachVideoToXPost(settings.publish, {
    isYtToXAutoLink: publishPipeline.isYtToXAutoLink,
    hasVideo: publishPipeline.hasVideo,
  });

  let thumbnailData: { thumbnailBase64: string; fileName: string; mimeType: string } | null = null;
  if (attachThumbnail && !attachVideo) {
    try {
      thumbnailData = await renderEpisodeThumbnailInOffscreen(episodeId);
    } catch (err) {
      console.warn('[agentCast] サムネイル PNG 生成に失敗したためテキストのみで続行します:', err);
    }
  }

  publishPipeline.message =
    twoStepMode && ytUrl
      ? 'サムネイル付き2段階リプライ方式で X.com 自動投稿を開始しています...'
      : ytUrl
        ? 'YouTube URL を含めて X.com 自動投稿を開始しています...'
        : 'X.com を開いて自動投稿を開始しています...';
  broadcastPublishStatus();

  const job: PendingPublishJob = {
    id: jobId,
    episodeId,
    mediaJobId: attachVideo ? publishPipeline.mediaJobId : undefined,
    platform: 'x',
    targetUrl,
    title: episode.title,
    description: '',
    postText: xPayload.postText,
    threadReplyText: xPayload.threadReplyText,
    expectedXHandle: settings.publish.xAccountHandle,
    youtubeUrl: ytUrl,
    twoStepReply: twoStepMode && Boolean(xPayload.replyText),
    replyText: xPayload.replyText || undefined,
    thumbnailBase64: thumbnailData?.thumbnailBase64,
    thumbnailFileName: thumbnailData?.fileName,
    thumbnailMimeType: thumbnailData?.mimeType,
    autoSubmit: publishPipeline.autoSubmit,
    fileName: attachVideo ? publishPipeline.fileName : undefined,
    mimeType: 'video/mp4',
    hasVideo: attachVideo,
    videoSizeBytes: attachVideo ? publishPipeline.videoSizeBytes : undefined,
    createdAt: Date.now(),
  };
  await startPublishJob(job);
}

async function startAutoPublishPipeline(
  episodeId: string,
  platforms: ('youtube' | 'x')[],
  autoSubmitOverride?: boolean
): Promise<PublishPipelineStatus> {
  if (publishPipeline.running) {
    throw new Error('現在別の自動投稿パイプラインが実行中です。完了または中止してから実行してください。');
  }

  const uniquePlatforms = Array.from(new Set(platforms));
  // Always run YouTube before X so X can include the published YouTube video URL
  const ordered: ('youtube' | 'x')[] = [];
  if (uniquePlatforms.includes('youtube')) ordered.push('youtube');
  if (uniquePlatforms.includes('x')) ordered.push('x');
  if (ordered.length === 0) {
    throw new Error('投稿先プラットフォームが指定されていません。');
  }

  const episode = await db.episodes.get(episodeId);
  if (!episode) {
    throw new Error('エピソードが見つかりません。');
  }
  if (episode.status !== 'ready') {
    throw new Error('音声生成が完了したエピソードのみ自動投稿できます。');
  }

  const settings = await getSettings();
  const autoSubmit =
    typeof autoSubmitOverride === 'boolean'
      ? autoSubmitOverride
      : settings.publish.autoPublishMode !== 'manual_confirm';

  // Verify host permissions upfront
  if (ordered.includes('youtube')) {
    const ytUrl = buildYouTubeStudioUploadUrl(settings.publish.youtubeChannelIdOrUrl);
    if (!(await canReadPage(ytUrl))) {
      throw new Error('YouTube Studio (studio.youtube.com) へのアクセス許可がありません。設定から許可してください。');
    }
  }
  if (ordered.includes('x')) {
    if (!(await canReadPage('https://x.com/'))) {
      throw new Error('X.com (x.com) へのアクセス許可がありません。設定から許可してください。');
    }
  }

  const isYtToXAutoLink = ordered.includes('youtube') && ordered.includes('x');
  const hasAudio = episode.chapters.some((c) => c.hasAudioBlob);
  const xNeedsVideo = shouldAttachVideoToXPost(settings.publish, { isYtToXAutoLink });
  const canRenderVideo = hasAudio || episode.episodeKind === 'deep_dive';
  const needsVideo =
    canRenderVideo && (ordered.includes('youtube') || (ordered.includes('x') && xNeedsVideo));

  publishPipeline.running = true;
  publishPipeline.episodeId = episodeId;
  publishPipeline.currentPlatform = ordered[0];
  publishPipeline.remainingPlatforms = ordered.slice(1);
  publishPipeline.autoSubmit = autoSubmit;
  publishPipeline.isYtToXAutoLink = isYtToXAutoLink;
  publishPipeline.youtubeUrl = episode.publishedYouTubeUrl;
  publishPipeline.xUrl = episode.publishedXUrl;
  publishPipeline.error = '';
  publishPipeline.hasVideo = false;
  publishPipeline.mediaJobId = undefined;
  publishPipeline.fileName = undefined;
  publishPipeline.videoSizeBytes = undefined;
  publishPipeline.message = needsVideo
    ? 'ポッドキャスト動画 (MP4) をレンダリング中...'
    : '投稿データを準備中...';
  broadcastPublishStatus();

  try {
    if (needsVideo) {
      const mediaJobId = `pub-media-${episodeId}-${Date.now()}`;
      const rendered = await renderEpisodeMp4InOffscreen(episodeId, mediaJobId);
      publishPipeline.hasVideo = rendered.hasVideo;
      if (rendered.hasVideo) {
        publishPipeline.mediaJobId = mediaJobId;
        publishPipeline.fileName = rendered.fileName;
        publishPipeline.videoSizeBytes = rendered.videoSizeBytes;
      }
    }

    await launchPublishPlatformStep(ordered[0]);
    return {
      running: publishPipeline.running,
      episodeId: publishPipeline.episodeId,
      currentPlatform: publishPipeline.currentPlatform,
      remainingPlatforms: [...publishPipeline.remainingPlatforms],
      message: publishPipeline.message,
      error: publishPipeline.error,
      youtubeUrl: publishPipeline.youtubeUrl,
      xUrl: publishPipeline.xUrl,
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    resetPublishPipeline('', errMsg);
    throw err;
  }
}

async function handlePublishResult(msg: {
  jobId: string;
  platform: 'youtube' | 'x';
  status: 'progress' | 'completed' | 'failed' | 'cancelled';
  message?: string;
  publishedUrl?: string;
}): Promise<void> {
  const episodeId = pendingPublishJob?.episodeId || publishPipeline.episodeId;

  const persistPublishedUrl = async (url: string | undefined) => {
    if (!episodeId || !url) return;
    const nowIso = new Date().toISOString();
    if (msg.platform === 'youtube') {
      await db.episodes.update(episodeId, {
        publishedYouTubeUrl: url,
        publishedYouTubeAt: nowIso,
        updatedAt: nowIso,
      });
      publishPipeline.youtubeUrl = url;
    } else if (msg.platform === 'x') {
      await db.episodes.update(episodeId, {
        publishedXUrl: url,
        publishedXAt: nowIso,
        updatedAt: nowIso,
      });
      publishPipeline.xUrl = url;
    }
    broadcastEvent({ type: 'EPISODES_UPDATED', episodeId });
  };

  if (msg.status === 'progress') {
    await persistPublishedUrl(msg.publishedUrl);
    if (publishPipeline.running) {
      publishPipeline.message = msg.message || publishPipeline.message;
      broadcastPublishStatus();
    }
    return;
  }

  if (msg.status === 'completed') {
    if (episodeId) {
      const nowIso = new Date().toISOString();
      if (msg.platform === 'youtube') {
        await db.episodes.update(episodeId, {
          publishedYouTubeUrl: msg.publishedUrl || undefined,
          publishedYouTubeAt: nowIso,
          updatedAt: nowIso,
        });
        if (msg.publishedUrl) {
          publishPipeline.youtubeUrl = msg.publishedUrl;
        }
      } else if (msg.platform === 'x') {
        await db.episodes.update(episodeId, {
          publishedXUrl: msg.publishedUrl || undefined,
          publishedXAt: nowIso,
          updatedAt: nowIso,
        });
        if (msg.publishedUrl) {
          publishPipeline.xUrl = msg.publishedUrl;
        }
      }
      broadcastEvent({ type: 'EPISODES_UPDATED', episodeId });
    }

    if (publishPipeline.running && publishPipeline.remainingPlatforms.length > 0) {
      const nextPlatform = publishPipeline.remainingPlatforms.shift()!;
      publishPipeline.message =
        msg.platform === 'youtube'
          ? 'YouTube 公開完了！続けて X.com への自動投稿を開始します...'
          : '次のプラットフォームへ自動投稿を開始します...';
      broadcastPublishStatus();
      try {
        await launchPublishPlatformStep(nextPlatform);
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        resetPublishPipeline('', `後続投稿エラー: ${errMsg}`);
      }
      return;
    }

    resetPublishPipeline(msg.message || '自動投稿が完了しました！', '');
    return;
  }

  // 親ポスト公開後のリプライ失敗など、部分的にURLが確定している場合は失敗/中止でも保存する
  await persistPublishedUrl(msg.publishedUrl);

  if (msg.status === 'cancelled') {
    cancelPublishPipeline(msg.message || '自動投稿を中止しました。');
    return;
  }

  // failed
  resetPublishPipeline('', msg.message || `${msg.platform} への自動投稿に失敗しました。`);
}

async function triggerAutoPublishAfterGenerate(episodeId: string): Promise<void> {
  const settings = await getSettings();
  const targets: ('youtube' | 'x')[] = [];
  if (settings.publish.autoPublishAfterGenerateYouTube) targets.push('youtube');
  if (settings.publish.autoPublishAfterGenerateX) targets.push('x');
  if (targets.length === 0) return;

  try {
    await startAutoPublishPipeline(
      episodeId,
      targets,
      settings.publish.autoPublishMode !== 'manual_confirm'
    );
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    publishPipeline.error = `生成後の自動投稿を開始できませんでした: ${errMsg}`;
    broadcastPublishStatus();
  }
}

function isPublishTarget(sender: chrome.runtime.MessageSender): boolean {
  return Boolean(sender.url && pendingPublishJob && pendingPublishTabId !== undefined &&
    sender.tab?.id === pendingPublishTabId &&
    toOriginPattern(sender.url) === toOriginPattern(pendingPublishJob.targetUrl));
}

async function startPublishJob(job: PendingPublishJob): Promise<number | undefined> {
  const hostname = job.platform === 'youtube' ? 'studio.youtube.com' : 'x.com';
  if (toOriginPattern(job.targetUrl) !== `https://${hostname}/*` ||
      !(await canReadPage(job.targetUrl))) {
    throw new Error('公開補助先へのアクセスが許可されていません。');
  }
  const tab = await chrome.tabs.create({
    url: job.targetUrl,
    active: true,
  });
  const tabId = tab.id;
  if (!tabId) return undefined;
  pendingPublishJob = job;
  pendingPublishTabId = tabId;
  pendingPublishVideoBlob = null;

  const expectedHost =
    job.platform === 'youtube' ? 'studio.youtube.com' : 'x.com';
  const helperFn =
    job.platform === 'youtube' ? injectYouTubePublishHelper : injectXPublishHelper;

  const tryInject = async () => {
    try {
      const current = await chrome.tabs.get(tabId);
      if (!current.url) return;
      if (!(await hasDataConsent()) || toOriginPattern(current.url) !== `https://${expectedHost}/*`) {
        return;
      }
      await chrome.scripting.executeScript({
        target: { tabId },
        func: helperFn,
      });
    } catch {
      // Ignore transient redirect errors
    }
  };

  const onUpdated = (updatedTabId: number, changeInfo: chrome.tabs.TabChangeInfo) => {
    if (updatedTabId === tabId && changeInfo.status === 'complete') {
      setTimeout(() => void tryInject(), 1100);
    }
  };

  const cleanup = (tabClosedByUser = false) => {
    if (pendingPublishTabId === tabId) {
      const activeJob = pendingPublishJob;
      const mediaId = activeJob?.mediaJobId || activeJob?.id;
      pendingPublishJob = null;
      pendingPublishTabId = undefined;
      pendingPublishVideoBlob = null;
      if (
        tabClosedByUser &&
        publishPipeline.running &&
        publishPipeline.currentPlatform === job.platform
      ) {
        cancelPublishPipeline(
          `${job.platform === 'youtube' ? 'YouTube Studio' : 'X.com'} のタブが閉じられたため自動投稿を中断しました。`
        );
      } else if (mediaId && publishPipeline.remainingPlatforms.length === 0) {
        void clearPublishMedia(mediaId).catch(() => {});
      }
    }
    chrome.tabs.onUpdated.removeListener(onUpdated);
    chrome.tabs.onRemoved.removeListener(onRemoved);
  };

  const onRemoved = (removedTabId: number) => {
    if (removedTabId === tabId) cleanup(true);
  };

  chrome.tabs.onUpdated.addListener(onUpdated);
  chrome.tabs.onRemoved.addListener(onRemoved);
  setTimeout(() => cleanup(false), 10 * 60 * 1000);

  void (async () => {
    await waitForTabReady(tabId, 16000);
    await sleep(1200);
    await tryInject();
  })();

  return tabId;
}

async function startGeminiKeySetup(): Promise<number | undefined> {
  if (!(await canReadPage('https://aistudio.google.com/apikey'))) {
    throw new Error('AI Studio へのアクセスが許可されていません。');
  }
  const tab = await chrome.tabs.create({
    url: 'https://aistudio.google.com/apikey',
    active: true,
  });
  const tabId = tab.id;
  if (!tabId) return undefined;

  const tryInject = async () => {
    try {
      const current = await chrome.tabs.get(tabId);
      if (!(await hasDataConsent()) || !current.url?.startsWith('https://aistudio.google.com/')) {
        return;
      }
      await chrome.scripting.executeScript({
        target: { tabId },
        func: injectAiStudioKeyHelper,
      });
    } catch {
      // Ignore transient navigation or permission errors while Google login redirects
    }
  };

  // Re-inject automatically when AI Studio finishes loading or redirects back after sign-in
  const onUpdated = (updatedTabId: number, changeInfo: chrome.tabs.TabChangeInfo) => {
    if (updatedTabId === tabId && changeInfo.status === 'complete') {
      setTimeout(() => void tryInject(), 900);
    }
  };

  const cleanup = () => {
    chrome.tabs.onUpdated.removeListener(onUpdated);
    chrome.tabs.onRemoved.removeListener(onRemoved);
  };

  const onRemoved = (removedTabId: number) => {
    if (removedTabId === tabId) cleanup();
  };

  chrome.tabs.onUpdated.addListener(onUpdated);
  chrome.tabs.onRemoved.addListener(onRemoved);
  setTimeout(cleanup, 5 * 60 * 1000);

  // Inject asynchronously so sendResponse({ ok: true, tabId }) returns IMMEDIATELY without timing out!
  void (async () => {
    await waitForTabReady(tabId, 16000);
    await sleep(1000);
    await tryInject();
  })();

  return tabId;
}

async function startOpenAiKeySetup(): Promise<number | undefined> {
  if (!(await canReadPage('https://platform.openai.com/api-keys'))) {
    throw new Error('OpenAI Platform へのアクセスが許可されていません。');
  }
  const tab = await chrome.tabs.create({
    url: 'https://platform.openai.com/api-keys',
    active: true,
  });
  const tabId = tab.id;
  if (!tabId) return undefined;

  const tryInject = async () => {
    try {
      const current = await chrome.tabs.get(tabId);
      if (!(await hasDataConsent()) || !current.url?.startsWith('https://platform.openai.com/')) {
        return;
      }
      await chrome.scripting.executeScript({
        target: { tabId },
        func: injectOpenAiKeyHelper,
      });
    } catch {
      // Ignore transient navigation or permission errors while OpenAI login redirects
    }
  };

  // Re-inject automatically when OpenAI Platform finishes loading or redirects back after sign-in
  const onUpdated = (updatedTabId: number, changeInfo: chrome.tabs.TabChangeInfo) => {
    if (updatedTabId === tabId && changeInfo.status === 'complete') {
      setTimeout(() => void tryInject(), 900);
    }
  };

  const cleanup = () => {
    chrome.tabs.onUpdated.removeListener(onUpdated);
    chrome.tabs.onRemoved.removeListener(onRemoved);
  };

  const onRemoved = (removedTabId: number) => {
    if (removedTabId === tabId) cleanup();
  };

  chrome.tabs.onUpdated.addListener(onUpdated);
  chrome.tabs.onRemoved.addListener(onRemoved);
  setTimeout(cleanup, 5 * 60 * 1000);

  void (async () => {
    await waitForTabReady(tabId, 16000);
    await sleep(1000);
    await tryInject();
  })();

  return tabId;
}


// ---------------------------------------------------------------------------
// Deep Dive Technical Video Studio Orchestration (v0.11.0)
// ---------------------------------------------------------------------------

function updateDeepDiveProgress(message: string, progressPercent: number | null): void {
  currentDeepDiveMessage = message;
  currentDeepDiveProgress = progressPercent;
  broadcastEvent({
    type: 'DEEP_DIVE_PROGRESS',
    isRunning: isDeepDiveRunning,
    message,
    progressPercent,
  });
}

async function openOrFocusDeepDiveTab(opts: {
  episodeId?: string;
  seedTabId?: number;
  keyword?: string;
}): Promise<number | undefined> {
  const baseUrl = chrome.runtime.getURL('deepdive.html');
  const params = new URLSearchParams();
  if (opts.episodeId) params.set('episodeId', opts.episodeId);
  if (typeof opts.seedTabId === 'number') params.set('seedTabId', String(opts.seedTabId));
  if (opts.keyword) params.set('keyword', opts.keyword);
  const fullUrl = params.toString() ? `${baseUrl}?${params.toString()}` : baseUrl;

  const allTabs = await chrome.tabs.query({}).catch(() => []);
  const existing = allTabs.find((t) => t.url && t.url.startsWith(baseUrl));
  if (existing?.id) {
    await chrome.tabs.update(existing.id, { active: true });
    if (typeof existing.windowId === 'number') {
      await chrome.windows.update(existing.windowId, { focused: true }).catch(() => {});
    }
    broadcastEvent({
      type: 'DEEP_DIVE_FOCUS_PARAMS',
      episodeId: opts.episodeId,
      seedTabId: opts.seedTabId,
      keyword: opts.keyword,
    });
    return existing.id;
  }

  const created = await chrome.tabs.create({ url: fullUrl, active: true });
  return created.id;
}

async function listReadableBrowserTabs(): Promise<ReadableTabSummary[]> {
  const tabs = await chrome.tabs.query({ currentWindow: true }).catch(() => []);
  const out: ReadableTabSummary[] = [];
  for (const t of tabs) {
    if (
      typeof t.id === 'number' &&
      typeof t.url === 'string' &&
      /^https?:\/\//i.test(t.url) &&
      !t.url.startsWith('https://gemini.google.com/') &&
      !t.url.startsWith('https://chatgpt.com/')
    ) {
      out.push({
        id: t.id,
        title: (t.title || t.url).trim(),
        url: t.url,
      });
    }
  }
  return out;
}

async function runDeepDiveLlmStage(
  mode: 'markdown' | 'json',
  prompt: string,
  settings: ExtensionSettings,
  sentinel: string,
  onProgress?: (detail: string) => void
): Promise<string> {
  await requireDataConsent();
  if (settings.aiMode === 'gemini_api') {
    return mode === 'markdown'
      ? generateMarkdownWithGemini(prompt, settings, onProgress)
      : generateTextWithGemini(prompt, settings);
  }
  if (settings.aiMode === 'openai_api') {
    return mode === 'markdown'
      ? generateMarkdownWithOpenAI(prompt, settings)
      : generateTextWithOpenAI(prompt, settings);
  }
  const provider = settings.aiMode === 'web_chatgpt' ? 'chatgpt' : 'gemini';
  return runPromptViaWebSession(provider, prompt, {
    ...(provider === 'gemini' ? { notebookName: AGENTCAST_NOTEBOOK_NAME } : {}),
    requireScriptKeys: mode === 'json',
    requiredSentinel: sentinel,
    onProgress,
  });
}

async function createDemoDeepDiveEpisode(): Promise<{ episodeId: string }> {
  const settings = await getSettings();
  const episodeId = `dd-demo-${Date.now()}`;
  const rawScript = createSampleDeepDiveScript(episodeId);
  const hydrated = hydrateSceneScriptTiming(rawScript);
  const chapters = convertSceneScriptToPodcastChapters(hydrated.script, settings);
  const nowIso = new Date().toISOString();

  const episode: PodcastEpisode = {
    id: episodeId,
    episodeKind: 'deep_dive',
    deepDiveKeyword: hydrated.script.episodeMeta.keyword,
    deepDiveFocusAngle: hydrated.script.episodeMeta.focusAngle,
    title: hydrated.script.episodeMeta.title,
    subtitle: hydrated.script.episodeMeta.focusAngle,
    createdAt: nowIso,
    updatedAt: nowIso,
    status: 'ready',
    providerLabel: 'Built-in Verified Spec Sample',
    ttsEngineLabel: 'macOS Web Speech / Visual Frame Timer',
    chapters,
    totalDurationSec: hydrated.totalDurationSec,
    sourceCount: hydrated.script.sources.length,
  };

  await db.transaction('rw', db.episodes, db.deepDiveScripts, async () => {
    await db.episodes.put(episode);
    await db.deepDiveScripts.put({
      episodeId,
      keyword: hydrated.script.episodeMeta.keyword,
      focusAngle: hydrated.script.episodeMeta.focusAngle,
      dossierMarkdown: SAMPLE_DEEP_DIVE_DOSSIER,
      sceneScript: hydrated.script,
      createdAt: nowIso,
      updatedAt: nowIso,
    });
  });

  broadcastEvent({ type: 'DEEP_DIVE_UPDATED', episodeId });
  broadcastEvent({ type: 'EPISODES_UPDATED', episodeId });
  return { episodeId };
}

async function saveEditedDeepDiveSceneScript(
  episodeId: string,
  rawScript: unknown
): Promise<{ episodeId: string; totalFrames: number; totalDurationSec: number }> {
  const validated = validateSceneScript(rawScript);
  if (!validated.ok) {
    throw new Error(`SceneScript 検証エラー: ${validated.issues[0]}`);
  }

  const existingEp = await db.episodes.get(episodeId);
  const existingDd = await db.deepDiveScripts.get(episodeId);
  if (!existingEp || !existingDd) {
    throw new Error('対象の Deep Dive エピソードが見つかりませんでした。');
  }

  const settings = await getSettings();
  const draftChapters = convertSceneScriptToPodcastChapters(validated.data, settings);
  const chapterDialogueSig = (ch?: (typeof draftChapters)[number]) =>
    !ch
      ? ''
      : `${ch.id}::${ch.turns.map((t) => `${t.speaker}:${t.spokenText || t.text}`).join('|')}`;

  const audioRecords = await db.chapterAudio
    .where('episodeId')
    .equals(episodeId)
    .sortBy('chapterIndex');
  const staleChapterKeys: string[] = [];
  const validAudioIndices = new Set<number>();
  const chapterDurationsSec: Record<string, number> = {};

  audioRecords.forEach((rec) => {
    const prevCh = existingEp.chapters[rec.chapterIndex];
    const nextCh = draftChapters[rec.chapterIndex];
    if (
      prevCh &&
      nextCh &&
      chapterDialogueSig(prevCh) === chapterDialogueSig(nextCh)
    ) {
      validAudioIndices.add(rec.chapterIndex);
      if (rec.durationSec > 0) {
        chapterDurationsSec[nextCh.id] = rec.durationSec;
      }
    } else {
      staleChapterKeys.push(rec.chapterKey);
    }
  });

  const hydrated = hydrateSceneScriptTiming(
    validated.data,
    Object.keys(chapterDurationsSec).length > 0 ? chapterDurationsSec : undefined
  );
  const chapters = convertSceneScriptToPodcastChapters(hydrated.script, settings).map((ch, idx) => {
    const hasAudio = validAudioIndices.has(idx);
    const measuredSec = chapterDurationsSec[ch.id];
    return {
      ...ch,
      hasAudioBlob: hasAudio,
      durationSec: hasAudio && measuredSec ? Math.round(measuredSec) : ch.durationSec,
    };
  });

  const nowIso = new Date().toISOString();
  await db.transaction('rw', [db.episodes, db.deepDiveScripts, db.chapterAudio], async () => {
    if (staleChapterKeys.length > 0) {
      await db.chapterAudio.bulkDelete(staleChapterKeys);
    }
    await db.deepDiveScripts.put({
      ...existingDd,
      keyword: hydrated.script.episodeMeta.keyword,
      focusAngle: hydrated.script.episodeMeta.focusAngle,
      sceneScript: hydrated.script,
      updatedAt: nowIso,
    });
    await db.episodes.put({
      ...existingEp,
      deepDiveKeyword: hydrated.script.episodeMeta.keyword,
      deepDiveFocusAngle: hydrated.script.episodeMeta.focusAngle,
      title: hydrated.script.episodeMeta.title,
      subtitle: hydrated.script.episodeMeta.focusAngle,
      chapters,
      totalDurationSec: hydrated.totalDurationSec,
      sourceCount: hydrated.script.sources.length,
      updatedAt: nowIso,
    });
  });

  broadcastEvent({ type: 'DEEP_DIVE_UPDATED', episodeId });
  broadcastEvent({ type: 'EPISODES_UPDATED', episodeId });
  return {
    episodeId,
    totalFrames: hydrated.totalFrames,
    totalDurationSec: hydrated.totalDurationSec,
  };
}

async function runDeepDiveBackgroundJob(opts: {
  keyword: string;
  focusAngle?: string;
  seedTabId?: number;
}): Promise<void> {
  if (isDeepDiveRunning) return;
  isDeepDiveRunning = true;
  lastDeepDiveError = '';
  updateDeepDiveProgress(`「${opts.keyword}」の集中調査を開始しています...`, 6);

  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const episodeId = `dd-${now}`;

  try {
    await withServiceWorkerKeepAlive(async () => {
      await requireDataConsent();
      const settings = await getSettings();
      const labels = getProviderLabels(settings);
      const focusAngle =
        opts.focusAngle || '内部アーキテクチャ・コード実装差分・運用トレードオフの深堀り';

      let effectiveTts = settings.ttsMode;
      if (effectiveTts === 'gemini_tts' && !settings.geminiApiKey.trim()) {
        effectiveTts = 'macos_speech';
      } else if (effectiveTts === 'openai_tts' && !settings.openaiApiKey.trim()) {
        effectiveTts = 'macos_speech';
      }

      const placeholder: PodcastEpisode = {
        id: episodeId,
        episodeKind: 'deep_dive',
        deepDiveKeyword: opts.keyword,
        deepDiveFocusAngle: focusAngle,
        title: `[Deep Dive] ${opts.keyword}（調査中...）`,
        subtitle: focusAngle,
        createdAt: nowIso,
        updatedAt: nowIso,
        status: 'generating_script',
        statusDetail: 'Stage 1/3: 一次ソース技術調査 Dossier を作成中...',
        providerLabel: labels.providerLabel,
        ttsEngineLabel:
          effectiveTts === 'macos_speech'
            ? 'macOS Web Speech (ローカル日本語音声)'
            : labels.ttsEngineLabel,
        chapters: [],
        totalDurationSec: 0,
        sourceCount: 0,
      };

      await db.episodes.put(placeholder);
      broadcastEvent({ type: 'DEEP_DIVE_UPDATED', episodeId });

      // Optional Seed Tab Extraction
      const seedItems: FeedItem[] = [];
      if (typeof opts.seedTabId === 'number') {
        updateDeepDiveProgress('参照シードタブから一次情報を抽出中...', 10);
        try {
          const extracted = await extractFromTab(opts.seedTabId, 0);
          if (!extracted.blocked && extracted.candidates.length > 0) {
            const ingested = await ingestCandidates(extracted.candidates.slice(0, 3));
            seedItems.push(...ingested.items);
          }
        } catch (seedErr) {
          console.warn('[agentCast Deep Dive] Seed tab extraction skipped:', seedErr);
        }
      }

      // Stage 1: Primary-Source Technical Dossier
      updateDeepDiveProgress(
        `Stage 1/3: ${labels.providerLabel} で一次ソース技術調査 Dossier を作成中...`,
        18
      );
      const stage1Prompt = buildStage1DossierPrompt({
        keyword: opts.keyword,
        focusAngle,
        seedItems,
        currentDateIso: nowIso,
      });
      const stage1Raw = await runDeepDiveLlmStage(
        'markdown',
        stage1Prompt,
        settings,
        DOSSIER_SENTINEL,
        (detail) => {
          updateDeepDiveProgress(`Stage 1/3 技術調査中: ${detail}`, 28);
        }
      );
      const dossierMarkdown = extractStage1Dossier(stage1Raw);

      // Stage 2: SceneScript v1.0 JSON Synthesis
      updateDeepDiveProgress(
        'Stage 2/3: 5画面 SceneScript JSON とカイ＆ミオ設計レビュー対話を合成中...',
        45
      );
      placeholder.statusDetail = 'Stage 2/3: 5画面 SceneScript JSON を合成中...';
      placeholder.updatedAt = new Date().toISOString();
      await db.episodes.put({ ...placeholder });
      broadcastEvent({ type: 'DEEP_DIVE_UPDATED', episodeId });

      const stage2Prompt = buildStage2SceneScriptPrompt({
        keyword: opts.keyword,
        focusAngle,
        dossierMarkdown,
        episodeId,
        recordedAtIso: nowIso,
        hostAName: settings.hostAName,
        hostBName: settings.hostBName,
      });
      const stage2Raw = await runDeepDiveLlmStage(
        'json',
        stage2Prompt,
        settings,
        SCENESCRIPT_SENTINEL,
        (detail) => {
          updateDeepDiveProgress(`Stage 2/3 SceneScript合成中: ${detail}`, 55);
        }
      );

      const dossierUrls = Array.from(
        new Set((dossierMarkdown.match(/https?:\/\/[^\s)>\]"'`]+/gi) || []).map((u) => u.replace(/[.,;]+$/, '')))
      );
      const fallbackUrls = [
        ...seedItems.map((item) => ({ title: item.title, url: item.url })),
        ...dossierUrls.map((url) => ({ url })),
      ];
      const fallbackMeta = {
        episodeId,
        keyword: opts.keyword,
        focusAngle,
        recordedAt: nowIso,
        fallbackUrls,
      };

      let validated = parseAndValidateSceneScriptResponse(stage2Raw, { fallbackMeta });
      if (!validated.ok) {
        // Stage 2.5: 1-Shot Deterministic Validation Repair (preserving Stage 2 partial fields + fallbackMeta)
        const stage2Partial = validated.partialObj;
        updateDeepDiveProgress(
          `Stage 2.5/3: SceneScript スキーマ不整合 (${validated.issues.length}件) を自動修復中...`,
          62
        );
        const repairPrompt = buildStage2RepairPrompt(
          validated.rawJsonText,
          validated.issues,
          fallbackMeta
        );
        const repairedRaw = await runDeepDiveLlmStage(
          'json',
          repairPrompt,
          settings,
          SCENESCRIPT_SENTINEL,
          (detail) => {
            updateDeepDiveProgress(`Stage 2.5/3 スキーマ修復中: ${detail}`, 66);
          }
        );
        validated = parseAndValidateSceneScriptResponse(repairedRaw, {
          fallbackMeta,
          previousPartial: stage2Partial,
        });
      }

      if (!validated.ok) {
        throw new Error(`SceneScript の生成・検証に失敗しました: ${validated.issues[0]}`);
      }

      const initialHydrated = hydrateSceneScriptTiming(validated.script);
      const chapters = convertSceneScriptToPodcastChapters(initialHydrated.script, settings);

      const workingEpisode: PodcastEpisode = {
        ...placeholder,
        title: initialHydrated.script.episodeMeta.title,
        subtitle: initialHydrated.script.episodeMeta.focusAngle,
        chapters,
        totalDurationSec: initialHydrated.totalDurationSec,
        sourceCount: initialHydrated.script.sources.length,
        status: effectiveTts === 'macos_speech' ? 'ready' : 'synthesizing_audio',
        statusDetail:
          effectiveTts === 'macos_speech'
            ? undefined
            : `Stage 3/3: チャプター 1/${chapters.length} の音声を合成中...`,
        updatedAt: new Date().toISOString(),
      };

      await db.transaction('rw', db.episodes, db.deepDiveScripts, async () => {
        await db.episodes.put(workingEpisode);
        await db.deepDiveScripts.put({
          episodeId,
          keyword: initialHydrated.script.episodeMeta.keyword,
          focusAngle: initialHydrated.script.episodeMeta.focusAngle,
          dossierMarkdown,
          sceneScript: initialHydrated.script,
          createdAt: nowIso,
          updatedAt: new Date().toISOString(),
        });
      });
      broadcastEvent({ type: 'DEEP_DIVE_UPDATED', episodeId });

      // Stage 3: Cloud TTS Audio Synthesis & Exact 30fps Timing Re-Hydration
      const { measuredChapterDurations, ttsWarnings } =
        effectiveTts !== 'macos_speech'
          ? await synthesizeDeepDiveChaptersAudio({
              episodeId,
              workingEpisode,
              effectiveTts,
              settings,
              progressStart: 70,
              progressEnd: 96,
              stagePrefix: 'Stage 3/3',
            })
          : { measuredChapterDurations: {} as Record<string, number>, ttsWarnings: [] as string[] };

      const finalHydrated = hydrateSceneScriptTiming(
        validated.script,
        Object.keys(measuredChapterDurations).length > 0 ? measuredChapterDurations : undefined
      );

      workingEpisode.status = 'ready';
      workingEpisode.statusDetail = undefined;
      workingEpisode.totalDurationSec = finalHydrated.totalDurationSec;
      workingEpisode.updatedAt = new Date().toISOString();

      await db.transaction('rw', db.episodes, db.deepDiveScripts, async () => {
        await db.episodes.put({ ...workingEpisode });
        await db.deepDiveScripts.put({
          episodeId,
          keyword: finalHydrated.script.episodeMeta.keyword,
          focusAngle: finalHydrated.script.episodeMeta.focusAngle,
          dossierMarkdown,
          sceneScript: finalHydrated.script,
          createdAt: nowIso,
          updatedAt: new Date().toISOString(),
        });
      });

      updateDeepDiveProgress('Deep Dive 解説動画が完成しました！', 100);
      broadcastEvent({
        type: 'DEEP_DIVE_FINISHED',
        episodeId,
        ...(ttsWarnings.length > 0 ? { warnings: ttsWarnings } : {}),
      });
      broadcastEvent({ type: 'DEEP_DIVE_UPDATED', episodeId });
      broadcastEvent({ type: 'EPISODES_UPDATED', episodeId });
    });
  } catch (err) {
    lastDeepDiveError = err instanceof Error ? err.message : String(err);
    await deleteEpisodeById(episodeId).catch(() => {});
    broadcastEvent({ type: 'DEEP_DIVE_ERROR', message: lastDeepDiveError });
  } finally {
    isDeepDiveRunning = false;
    currentDeepDiveProgress = null;
    updateDeepDiveProgress('', null);
  }
}

async function synthesizeDeepDiveChaptersAudio(opts: {
  episodeId: string;
  workingEpisode: PodcastEpisode;
  effectiveTts: 'gemini_tts' | 'openai_tts';
  settings: ExtensionSettings;
  progressStart: number;
  progressEnd: number;
  stagePrefix: string;
}): Promise<{
  measuredChapterDurations: Record<string, number>;
  synthesizedCount: number;
  ttsWarnings: string[];
}> {
  const { episodeId, workingEpisode, effectiveTts, settings, progressStart, progressEnd, stagePrefix } = opts;
  const measuredChapterDurations: Record<string, number> = {};
  const ttsWarnings: string[] = [];
  let synthesizedCount = 0;
  let consecutiveTtsFailures = 0;

  await withPaidApiJobBudget('deep-dive-tts', MAX_PAID_CALLS_PER_JOB, async () => {
  for (let i = 0; i < workingEpisode.chapters.length; i++) {
    await requireDataConsent();
    if (i > 0) {
      await sleep(700);
    }
    const ch = workingEpisode.chapters[i];
    const ratio = i / Math.max(1, workingEpisode.chapters.length);
    const pct = Math.round(progressStart + ratio * (progressEnd - progressStart));
    const msg = `${stagePrefix}: チャプター ${i + 1}/${workingEpisode.chapters.length}「${ch.title.slice(0, 20)}」の音声を合成中...`;
    updateDeepDiveProgress(msg, pct);
    workingEpisode.statusDetail = msg;
    workingEpisode.updatedAt = new Date().toISOString();
    await db.episodes.put({ ...workingEpisode });
    broadcastEvent({ type: 'DEEP_DIVE_UPDATED', episodeId });

    try {
      const audioRes =
        effectiveTts === 'gemini_tts'
          ? await synthesizeChapterWithGeminiTts(ch, settings, {
              onProgress: (detail) => {
                updateDeepDiveProgress(
                  `${stagePrefix}: チャプター ${i + 1}/${workingEpisode.chapters.length} — ${detail}`,
                  pct
                );
              },
            })
          : await synthesizeChapterWithOpenAITts(ch, settings);

      await db.chapterAudio.put({
        chapterKey: makeChapterKey(episodeId, i),
        episodeId,
        chapterIndex: i,
        blob: audioRes.blob,
        mimeType: audioRes.mimeType,
        durationSec: audioRes.durationSec,
        createdAt: new Date().toISOString(),
      });

      measuredChapterDurations[ch.id] = audioRes.durationSec;
      workingEpisode.chapters[i] = {
        ...ch,
        durationSec: audioRes.durationSec,
        hasAudioBlob: true,
      };
      synthesizedCount++;
      consecutiveTtsFailures = 0;
      workingEpisode.updatedAt = new Date().toISOString();
      await db.episodes.put({ ...workingEpisode });
      broadcastEvent({ type: 'DEEP_DIVE_UPDATED', episodeId });
    } catch (ttsErr) {
      consecutiveTtsFailures += 1;
      const reason = ttsErr instanceof Error ? ttsErr.message : String(ttsErr);
      console.warn(`[agentCast Deep Dive] Chapter ${i} TTS failed:`, ttsErr);
      ttsWarnings.push(`Ch${i + 1}: ${reason}`);
      if (isFatalPaidApiError(ttsErr) || consecutiveTtsFailures >= 2) {
        ttsWarnings.push('課金・クォータ保護のため、残りのチャプターのAPI呼び出しを自動停止しました。');
        break;
      }
    }
  }
  });

  return { measuredChapterDurations, synthesizedCount, ttsWarnings };
}

async function runDeepDiveAudioSynthesisJob(episodeId: string): Promise<void> {
  if (isDeepDiveRunning) return;
  isDeepDiveRunning = true;
  lastDeepDiveError = '';
  updateDeepDiveProgress('Deep Dive 音声合成の準備中...', 5);

  try {
    await withServiceWorkerKeepAlive(async () => {
      await requireDataConsent();
      const settings = await getSettings();
      const labels = getProviderLabels(settings);

      if (settings.ttsMode === 'macos_speech') {
        throw new Error(
          '現在のTTS設定が「macOS Web Speech」になっています。サイドバーの「設定」タブで「Gemini Multi-Speaker TTS」または「OpenAI TTS」を選択し、APIキーを設定してください。'
        );
      }
      if (settings.ttsMode === 'gemini_tts' && !settings.geminiApiKey.trim()) {
        throw new Error(
          'Gemini TTS 用の API キーが未設定です。サイドバーの「設定」タブで設定してください。'
        );
      }
      if (settings.ttsMode === 'openai_tts' && !settings.openaiApiKey.trim()) {
        throw new Error(
          'OpenAI TTS 用の API キーが未設定です。サイドバーの「設定」タブで設定してください。'
        );
      }

      const [existingEp, existingDd] = await Promise.all([
        db.episodes.get(episodeId),
        db.deepDiveScripts.get(episodeId),
      ]);
      if (!existingEp || !existingDd) {
        throw new Error('対象の Deep Dive エピソードが見つかりませんでした。');
      }

      const hydratedBase = hydrateSceneScriptTiming(existingDd.sceneScript);
      const chapters =
        existingEp.chapters.length > 0
          ? existingEp.chapters.map((ch) => ({ ...ch }))
          : convertSceneScriptToPodcastChapters(hydratedBase.script, settings);

      const workingEpisode: PodcastEpisode = {
        ...existingEp,
        ttsEngineLabel: labels.ttsEngineLabel,
        chapters,
        status: 'synthesizing_audio',
        statusDetail: `${labels.ttsEngineLabel} で音声を合成中...`,
        updatedAt: new Date().toISOString(),
      };
      await db.episodes.put({ ...workingEpisode });
      broadcastEvent({ type: 'DEEP_DIVE_UPDATED', episodeId });

      const { measuredChapterDurations, synthesizedCount, ttsWarnings } =
        await synthesizeDeepDiveChaptersAudio({
          episodeId,
          workingEpisode,
          effectiveTts: settings.ttsMode,
          settings,
          progressStart: 10,
          progressEnd: 95,
          stagePrefix: labels.ttsEngineLabel,
        });

      const finalHydrated = hydrateSceneScriptTiming(
        hydratedBase.script,
        Object.keys(measuredChapterDurations).length > 0 ? measuredChapterDurations : undefined
      );

      workingEpisode.status = 'ready';
      workingEpisode.statusDetail = undefined;
      workingEpisode.totalDurationSec = finalHydrated.totalDurationSec;
      workingEpisode.updatedAt = new Date().toISOString();

      await db.transaction('rw', db.episodes, db.deepDiveScripts, async () => {
        await db.episodes.put({ ...workingEpisode });
        await db.deepDiveScripts.put({
          ...existingDd,
          sceneScript: finalHydrated.script,
          updatedAt: new Date().toISOString(),
        });
      });

      if (synthesizedCount === 0 && ttsWarnings.length > 0) {
        throw new Error(`音声合成に失敗しました: ${ttsWarnings[0]}`);
      }

      updateDeepDiveProgress('Deep Dive の音声合成が完了しました！', 100);
      broadcastEvent({
        type: 'DEEP_DIVE_FINISHED',
        episodeId,
        ...(ttsWarnings.length > 0 ? { warnings: ttsWarnings } : {}),
      });
      broadcastEvent({ type: 'DEEP_DIVE_UPDATED', episodeId });
      broadcastEvent({ type: 'EPISODES_UPDATED', episodeId });
    });
  } catch (err) {
    lastDeepDiveError = err instanceof Error ? err.message : String(err);
    const ep = await db.episodes.get(episodeId).catch(() => undefined);
    if (ep && ep.status === 'synthesizing_audio') {
      await db.episodes.put({ ...ep, status: 'ready', statusDetail: undefined }).catch(() => {});
    }
    broadcastEvent({ type: 'DEEP_DIVE_ERROR', message: lastDeepDiveError });
    broadcastEvent({ type: 'DEEP_DIVE_UPDATED', episodeId });
  } finally {
    isDeepDiveRunning = false;
    currentDeepDiveProgress = null;
    updateDeepDiveProgress('', null);
  }
}
