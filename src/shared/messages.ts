import type {
  BuildMeta,
  ExtractedCandidate,
  ExtensionSettings,
  ExtractionStrategy,
  PlaybackState,
  PodcastEpisode,
  SourceId,
  TTSMode,
} from './types';

export interface CustomExtractRule {
  strategy: ExtractionStrategy;
  cssSelector?: string;
  siteName?: string;
}

export interface ExtractionResultPayload {
  blocked: boolean;
  blockReason?: 'auth_required' | 'captcha_detected';
  blockMessage?: string;
  candidates: ExtractedCandidate[];
}

export type RuntimeRequest =
  | { type: 'CAPTURE_ACTIVE_TAB' }
  | { type: 'CAPTURE_AND_GENERATE_ACTIVE_TAB' }
  | { type: 'PATROL_SOURCES'; sources?: SourceId[] }
  | { type: 'PATROL_AND_GENERATE'; sources?: SourceId[]; autoPlay?: boolean }
  | { type: 'PATROL_CUSTOM_SITE'; siteId: string; generateAfter?: boolean }
  | { type: 'LIST_TAB_GROUPS' }
  | { type: 'PATROL_TAB_GROUP'; groupId: number; generateAfter?: boolean }
  | { type: 'PATROL_ALL_TABS'; generateAfter?: boolean }
  | {
      type: 'GENERATE_EPISODE_FROM_QUEUE';
      itemIds?: string[];
      durationMin?: number;
      durationMode?: 'fixed' | 'auto';
    }
  | {
      type: 'RESYNTHESIZE_EPISODE_AUDIO';
      episodeId: string;
      ttsMode: TTSMode;
      geminiTtsModel?: string;
      openaiTtsModel?: string;
      hostAVoice?: string;
      hostBVoice?: string;
      mode?: 'duplicate' | 'overwrite';
    }
  | { type: 'DELETE_EPISODE'; episodeId: string }
  | { type: 'CLEANUP_STALE_EPISODES' }
  | { type: 'GET_JOB_STATUS' }
  | { type: 'CREATE_DEMO_EPISODE' }
  | { type: 'PASSIVE_CANDIDATES'; candidates: ExtractedCandidate[]; pageUrl: string }
  | { type: 'CONTENT_EXTRACT_NOW'; scrollSteps?: number; customRule?: CustomExtractRule }
  | {
      type: 'WEB_LLM_PROMPT';
      provider: 'chatgpt' | 'gemini';
      prompt: string;
    }
  | { type: 'PLAY_EPISODE'; episodeId: string; chapterIndex?: number }
  | { type: 'TOGGLE_PLAY_PAUSE' }
  | { type: 'SKIP_CHAPTER'; delta: 1 | -1 }
  | { type: 'SEEK_RELATIVE'; deltaSec: number }
  | { type: 'SET_PLAYBACK_RATE'; rate: number }
  | { type: 'GET_PLAYBACK_STATE' }
  | { type: 'OFFSCREEN_PLAY_EPISODE'; episode: PodcastEpisode; chapterIndex: number; rate: number }
  | { type: 'OFFSCREEN_TOGGLE_PLAY_PAUSE' }
  | { type: 'OFFSCREEN_SKIP_CHAPTER'; delta: 1 | -1 }
  | { type: 'OFFSCREEN_SEEK_RELATIVE'; deltaSec: number }
  | { type: 'OFFSCREEN_SET_RATE'; rate: number }
  | { type: 'OFFSCREEN_GET_STATE' }
  | { type: 'OFFSCREEN_STATE_PUSH'; state: PlaybackState }
  | { type: 'OFFSCREEN_RENDER_MP4'; episodeId: string; jobId: string }
  | { type: 'OFFSCREEN_RENDER_THUMBNAIL'; episodeId: string }
  | { type: 'TRIGGER_DEV_RELOAD_NOW' }
  | { type: 'GET_DEV_BUILD_STATUS' }
  | { type: 'UPDATE_SETTINGS'; settings: Partial<ExtensionSettings> }
  | { type: 'START_GEMINI_KEY_SETUP' }
  | { type: 'GEMINI_KEY_CAPTURED'; apiKey: string; closeSetupTab?: boolean }
  | { type: 'VERIFY_GEMINI_KEY'; apiKey?: string }
  | { type: 'START_OPENAI_KEY_SETUP' }
  | { type: 'OPENAI_KEY_CAPTURED'; apiKey: string; closeSetupTab?: boolean }
  | { type: 'VERIFY_OPENAI_KEY'; apiKey?: string }
  | { type: 'START_PUBLISH_JOB'; job: PendingPublishJob }
  | {
      type: 'AUTO_PUBLISH_EPISODE';
      episodeId: string;
      platforms: ('youtube' | 'x')[];
      autoSubmit?: boolean;
    }
  | { type: 'CANCEL_PUBLISH_PIPELINE' }
  | { type: 'GET_PUBLISH_STATUS' }
  | { type: 'GET_PENDING_PUBLISH_JOB' }
  | { type: 'GET_PENDING_PUBLISH_VIDEO_CHUNK'; jobId: string; offset: number; length: number }
  | {
      type: 'REPORT_PUBLISH_RESULT';
      jobId: string;
      platform: 'youtube' | 'x';
      status: 'progress' | 'completed' | 'failed' | 'cancelled';
      message?: string;
      publishedUrl?: string;
    }
  | { type: 'CLEAR_PENDING_PUBLISH_JOB' }
  | { type: 'RADAR_CHECK'; platforms?: ('youtube' | 'x')[] }
  | { type: 'RADAR_IMPORT_YOUTUBE_SUBS' }
  | { type: 'RADAR_IMPORT_X_FOLLOWING'; maxCount?: number }
  | { type: 'RADAR_ADD_TARGET'; platform: 'youtube' | 'x'; input: string; name?: string }
  | { type: 'RADAR_GENERATE_EPISODE'; checkFirst?: boolean }
  | { type: 'SUMMARIZE_YOUTUBE_VIDEO'; videoUrl: string; force?: boolean }
  | { type: 'SUMMARIZE_ACTIVE_YOUTUBE_TAB' }
  | { type: 'GET_DIGEST_PROGRESS' }
  | { type: 'ORGANIZE_GEMINI_NOTEBOOK'; notebookName?: string }
  | {
      type: 'GEMINI_NOTEBOOK_ORGANIZE_PROGRESS';
      scanned: number;
      total: number;
      added: number;
      already: number;
      skipped: number;
      stage: string;
    }
  | {
      type: 'OPEN_DEEP_DIVE_TAB';
      episodeId?: string;
      seedTabId?: number;
      keyword?: string;
    }
  | { type: 'LIST_READABLE_TABS' }
  | {
      type: 'START_DEEP_DIVE_GENERATION';
      keyword: string;
      focusAngle?: string;
      seedTabId?: number;
    }
  | { type: 'CREATE_DEMO_DEEP_DIVE' }
  | {
      type: 'SAVE_DEEP_DIVE_SCENESCRIPT';
      episodeId: string;
      sceneScript: unknown;
    }
  | { type: 'SYNTHESIZE_DEEP_DIVE_AUDIO'; episodeId: string }
  | { type: 'GET_DEEP_DIVE_JOB_STATUS' };

export interface PendingPublishJob {
  id: string;
  episodeId?: string;
  mediaJobId?: string;
  platform: 'youtube' | 'x';
  targetUrl: string;
  title: string;
  description: string;
  postText: string;
  threadReplyText: string;
  visibility?: 'unlisted' | 'private' | 'public';
  channelName?: string;
  /** YouTube 公開時に自動追加するポッドキャスト名または再生リストID (PL...) */
  podcastPlaylistName?: string;
  expectedXHandle?: string;
  youtubeUrl?: string;
  /** 2段階リプライ方式を有効にするか */
  twoStepReply?: boolean;
  /** 2段階目のリプライ本文（YouTubeリンク等） */
  replyText?: string;
  /** 親ポストに添付するサムネイル画像の Base64 */
  thumbnailBase64?: string;
  thumbnailFileName?: string;
  thumbnailMimeType?: string;
  /** リプライ送信前のランダム待機下限・上限 (ms) */
  replyDelayMinMs?: number;
  replyDelayMaxMs?: number;
  autoSubmit?: boolean;
  fileName?: string;
  mimeType?: string;
  hasVideo?: boolean;
  videoSizeBytes?: number;
  videoBase64?: string;
  createdAt: number;
}

export interface PublishPipelineStatus {
  running: boolean;
  episodeId: string | null;
  currentPlatform: 'youtube' | 'x' | null;
  remainingPlatforms: ('youtube' | 'x')[];
  message: string;
  error: string;
  youtubeUrl?: string;
  xUrl?: string;
}

export interface DevBuildStatus {
  currentBuild: BuildMeta | null;
  pendingBuild: BuildMeta | null;
}
