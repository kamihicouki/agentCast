import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  drawDeepDiveFrame,
  renderDeepDiveThumbnailPng,
  renderDeepDiveToMp4,
} from '../../deep-dive/canvas-renderer';
import {
  buildDeepDiveYoutubeDescription,
  findBeatIndexAtFrame,
  formatMmSsFromFrames,
  hydrateSceneScriptTiming,
  validateSceneScript,
  type DeepDiveThemeMode,
  type SceneScript,
} from '../../deep-dive/scene-script';
import {
  DATA_CONSENT_KEY,
  DATA_CONSENT_REQUIRED,
  DATA_CONSENT_VERSION,
  PRIVACY_POLICY_URL,
  hasCurrentDataConsent,
  hasDataConsent,
} from '../../shared/data-consent';
import type { PublishPipelineStatus, RuntimeRequest } from '../../shared/messages';
import { ensureHostPermissionsForUrls } from '../../shared/permissions';
import { buildYouTubeStudioUploadUrl } from '../../shared/publish-utils';
import {
  APP_THEMES,
  DEFAULT_SETTINGS,
  type AppThemeId,
  type ExtensionSettings,
  type PodcastEpisode,
  type ReadableTabSummary,
} from '../../shared/types';
import { db, getSettings, type ChapterAudioRecord, type DeepDiveScriptRecord } from '../../storage/db';

type WorkbenchTab = 'beats' | 'dossier' | 'json' | 'youtube';
const SPEED_OPTIONS = [1.0, 1.25, 1.5, 1.75, 2.0];

export function DeepDiveApp() {
  const [accepted, setAccepted] = useState<boolean | null>(DATA_CONSENT_REQUIRED ? null : true);

  useEffect(() => {
    if (!DATA_CONSENT_REQUIRED) return;
    let mounted = true;
    const onChange: Parameters<typeof chrome.storage.onChanged.addListener>[0] = (changes, area) => {
      if (area !== 'local' || !changes[DATA_CONSENT_KEY]) return;
      setAccepted(hasCurrentDataConsent(changes[DATA_CONSENT_KEY].newValue));
    };
    chrome.storage.onChanged.addListener(onChange);
    void hasDataConsent()
      .then((v) => {
        if (mounted) setAccepted(v);
      })
      .catch(() => {
        if (mounted) setAccepted(false);
      });
    return () => {
      mounted = false;
      chrome.storage.onChanged.removeListener(onChange);
    };
  }, []);

  if (!accepted) {
    return (
      <main className="dd-layout" style={{ gridTemplateColumns: '1fr', maxWidth: 680 }}>
        <section className="dd-card">
          <h1 className="dd-title">agentCast Deep Dive のデータ取り扱い</h1>
          <p>
            指定したキーワードや参照タブの本文、生成した調査 Dossier・SceneScript・音声は Chrome 内に保存され、設定した AI / TTS プロバイダへ送信されます。
          </p>
          <p>
            <a href={PRIVACY_POLICY_URL} target="_blank" rel="noreferrer">
              プライバシーポリシー
            </a>
          </p>
          <button
            type="button"
            className="dd-btn dd-btn-primary"
            onClick={() => {
              void chrome.storage.local
                .set({ [DATA_CONSENT_KEY]: DATA_CONSENT_VERSION })
                .then(() => setAccepted(true));
            }}
          >
            同意して Deep Dive Studio を開く
          </button>
        </section>
      </main>
    );
  }

  return <DeepDiveStudio />;
}

function DeepDiveStudio() {
  const [settings, setSettings] = useState<ExtensionSettings>(DEFAULT_SETTINGS);
  const [episodes, setEpisodes] = useState<PodcastEpisode[]>([]);
  const [recordsMap, setRecordsMap] = useState<Record<string, DeepDiveScriptRecord>>({});
  const [selectedEpisodeId, setSelectedEpisodeId] = useState<string | null>(null);
  const [audioRecords, setAudioRecords] = useState<ChapterAudioRecord[]>([]);
  const [audioRefreshSeq, setAudioRefreshSeq] = useState<number>(0);

  // Research form state
  const [keyword, setKeyword] = useState<string>('');
  const [focusAngle, setFocusAngle] = useState<string>('');
  const [readableTabs, setReadableTabs] = useState<ReadableTabSummary[]>([]);
  const [seedTabId, setSeedTabId] = useState<string>('');

  // Background generation state
  const [isGenerating, setIsGenerating] = useState<boolean>(false);
  const [genMessage, setGenMessage] = useState<string>('');
  const [genProgress, setGenProgress] = useState<number | null>(null);

  // Playback & Stage visual controls
  const [currentFrame, setCurrentFrame] = useState<number>(0);
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [playbackSpeed, setPlaybackSpeed] = useState<number>(1.0);
  const [videoTheme, setVideoTheme] = useState<DeepDiveThemeMode>('dark_chassis');
  const [forceQuoteFallback, setForceQuoteFallback] = useState<boolean>(false);
  const [webSpeechEnabled, setWebSpeechEnabled] = useState<boolean>(false);

  // Workbench & Export state
  const [wbTab, setWbTab] = useState<WorkbenchTab>('beats');
  const [jsonDraft, setJsonDraft] = useState<string>('');
  const [jsonStatus, setJsonStatus] = useState<{ ok: boolean; text: string } | null>(null);
  const [isExporting, setIsExporting] = useState<boolean>(false);
  const [exportMsg, setExportMsg] = useState<string>('');
  const [publishStatus, setPublishStatus] = useState<PublishPipelineStatus | null>(null);
  const [toastMsg, setToastMsg] = useState<string>('');
  const [errorMsg, setErrorMsg] = useState<string>('');

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const audioElRef = useRef<HTMLAudioElement | null>(null);
  const activeChapterUrlRef = useRef<string | null>(null);
  const activeAudioChapterIdxRef = useRef<number>(-1);
  const rafRef = useRef<number | null>(null);
  const lastTickRef = useRef<number>(0);
  const lastSpokenBeatRef = useRef<string | null>(null);
  const demoBootstrappedRef = useRef<boolean>(false);

  const showToast = useCallback((msg: string) => {
    setToastMsg(msg);
    window.setTimeout(() => {
      setToastMsg((prev) => (prev === msg ? '' : prev));
    }, 3200);
  }, []);

  const refreshTabs = useCallback(async () => {
    try {
      const res = (await chrome.runtime.sendMessage({
        type: 'LIST_READABLE_TABS',
      } satisfies RuntimeRequest)) as { ok?: boolean; tabs?: ReadableTabSummary[] };
      if (res?.ok && Array.isArray(res.tabs)) {
        setReadableTabs(res.tabs);
      }
    } catch {
      // Ignore outside extension runtime
    }
  }, []);

  const refreshAll = useCallback(async (preferEpisodeId?: string) => {
    const [savedSettings, allDd] = await Promise.all([
      getSettings(),
      db.deepDiveScripts.toArray(),
    ]);
    setSettings(savedSettings);
    const ddMap: Record<string, DeepDiveScriptRecord> = {};
    allDd.forEach((r) => {
      ddMap[r.episodeId] = r;
    });
    setRecordsMap(ddMap);

    const ddEps = await db.episodes
      .orderBy('createdAt')
      .reverse()
      .filter((e) => e.episodeKind === 'deep_dive' || Boolean(ddMap[e.id]))
      .limit(60)
      .toArray();
    if (preferEpisodeId && !ddEps.some((e) => e.id === preferEpisodeId)) {
      const explicitEp = await db.episodes.get(preferEpisodeId);
      if (explicitEp && (explicitEp.episodeKind === 'deep_dive' || Boolean(ddMap[explicitEp.id]))) {
        ddEps.unshift(explicitEp);
      }
    }
    setEpisodes(ddEps);
    setAudioRefreshSeq((n) => n + 1);

    if (ddEps.length === 0 && !demoBootstrappedRef.current) {
      demoBootstrappedRef.current = true;
      const demoRes = (await chrome.runtime
        .sendMessage({ type: 'CREATE_DEMO_DEEP_DIVE' } satisfies RuntimeRequest)
        .catch(() => null)) as { ok?: boolean; episodeId?: string } | null;
      if (demoRes?.ok) {
        await refreshAll(demoRes.episodeId);
        return;
      }
    }

    setSelectedEpisodeId((prev) => {
      if (preferEpisodeId && ddEps.some((e) => e.id === preferEpisodeId)) return preferEpisodeId;
      if (prev && ddEps.some((e) => e.id === prev)) return prev;
      return ddEps[0]?.id || null;
    });
  }, []);

  // Apply app shell theme
  useEffect(() => {
    const activeTheme: AppThemeId = settings.theme || 'braun';
    document.documentElement.dataset.theme = activeTheme;
  }, [settings.theme]);

  // Initial URL query params & runtime listeners
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const urlEp = params.get('episodeId') || undefined;
    const urlSeed = params.get('seedTabId');
    const urlKw = params.get('keyword');
    if (urlSeed) setSeedTabId(urlSeed);
    if (urlKw) setKeyword(urlKw);

    void refreshAll(urlEp);
    void refreshTabs();

    chrome.runtime
      .sendMessage({ type: 'GET_DEEP_DIVE_JOB_STATUS' } satisfies RuntimeRequest)
      .then((res) => {
        if (res?.ok) {
          setIsGenerating(Boolean(res.isRunning));
          setGenMessage(res.message || '');
          setGenProgress(typeof res.progressPercent === 'number' ? res.progressPercent : null);
          if (res.lastError) setErrorMsg(res.lastError);
        }
      })
      .catch(() => {});

    const onMsg = (msg: Record<string, unknown>) => {
      if (msg?.type === 'DEEP_DIVE_PROGRESS') {
        setIsGenerating(Boolean(msg.isRunning));
        setGenMessage(typeof msg.message === 'string' ? msg.message : '');
        setGenProgress(typeof msg.progressPercent === 'number' ? msg.progressPercent : null);
      } else if (msg?.type === 'DEEP_DIVE_UPDATED') {
        const epId = typeof msg.episodeId === 'string' ? msg.episodeId : undefined;
        void refreshAll(epId);
      } else if (msg?.type === 'DEEP_DIVE_FINISHED') {
        setIsGenerating(false);
        setGenMessage('');
        setGenProgress(null);
        const epId = typeof msg.episodeId === 'string' ? msg.episodeId : undefined;
        void refreshAll(epId);
        const warnings = Array.isArray(msg.warnings)
          ? msg.warnings.filter((w): w is string => typeof w === 'string' && w.trim().length > 0)
          : [];
        if (warnings.length > 0) {
          setErrorMsg(`音声合成で一部エラーが発生しました（MP4が無音になる場合があります）: ${warnings[0]}`);
          showToast('完了しましたが音声合成に一部エラーがあります');
        } else {
          showToast('Deep Dive 解説動画の処理が完了しました');
        }
      } else if (msg?.type === 'DEEP_DIVE_ERROR' && typeof msg.message === 'string') {
        setIsGenerating(false);
        setGenMessage('');
        setGenProgress(null);
        setErrorMsg(msg.message);
      } else if (msg?.type === 'DEEP_DIVE_FOCUS_PARAMS') {
        if (typeof msg.seedTabId === 'number') setSeedTabId(String(msg.seedTabId));
        if (typeof msg.keyword === 'string' && msg.keyword) setKeyword(msg.keyword);
        if (typeof msg.episodeId === 'string' && msg.episodeId) {
          setSelectedEpisodeId(msg.episodeId);
        }
        void refreshTabs();
      } else if (msg?.type === 'PUBLISH_STATUS' && msg.status) {
        const nextStatus = msg.status as PublishPipelineStatus;
        setPublishStatus(nextStatus);
        if (!nextStatus.running && nextStatus.error) {
          setErrorMsg(nextStatus.error);
        }
      }
    };

    chrome.runtime.onMessage.addListener(onMsg);
    return () => chrome.runtime.onMessage.removeListener(onMsg);
  }, [refreshAll, refreshTabs, showToast]);

  // Reset playback & frame cursor only when switching to a different episode
  useEffect(() => {
    stopPlayback();
    setCurrentFrame(0);
  }, [selectedEpisodeId]);

  // Reload chapter audio blobs when episode changes OR background TTS finishes updating audio
  useEffect(() => {
    if (!selectedEpisodeId) {
      setAudioRecords([]);
      return;
    }
    let cancelled = false;
    const targetEpisodeId = selectedEpisodeId;
    void db.chapterAudio
      .where('episodeId')
      .equals(targetEpisodeId)
      .sortBy('chapterIndex')
      .then((recs) => {
        if (!cancelled) {
          setAudioRecords(recs);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [selectedEpisodeId, audioRefreshSeq]);

  const selectedEpisode = useMemo(
    () => episodes.find((e) => e.id === selectedEpisodeId) || episodes[0] || null,
    [episodes, selectedEpisodeId]
  );

  const activeRecord = selectedEpisode ? recordsMap[selectedEpisode.id] : undefined;

  const hydratedBundle = useMemo(() => {
    if (!activeRecord?.sceneScript) return null;
    const measured: Record<string, number> = {};
    audioRecords.forEach((rec) => {
      const ch = activeRecord.sceneScript.chapters[rec.chapterIndex];
      if (ch && rec.durationSec > 0) {
        measured[ch.chapterId] = rec.durationSec;
      }
    });
    return hydrateSceneScriptTiming(
      activeRecord.sceneScript,
      Object.keys(measured).length > 0 ? measured : undefined
    );
  }, [activeRecord, audioRecords]);

  // Sync JSON editor when episode changes
  useEffect(() => {
    if (hydratedBundle?.script) {
      setJsonDraft(JSON.stringify(hydratedBundle.script, null, 2));
      setVideoTheme(hydratedBundle.script.episodeMeta.theme || 'dark_chassis');
      setJsonStatus({
        ok: true,
        text: `schema valid · ${hydratedBundle.script.beats.length} beats / ${hydratedBundle.totalFrames} frames`,
      });
    }
  }, [selectedEpisode?.id, hydratedBundle?.script]);

  // Chapter frame ranges for seamless synthesized audio <-> 30fps canvas sync
  const chapterFrameRanges = useMemo(() => {
    if (!hydratedBundle) return [];
    const script = hydratedBundle.script;
    return script.chapters.map((ch, idx) => {
      const chBeats = script.beats.filter((b) => b.chapterId === ch.chapterId);
      const startFrame = chBeats[0]?.timing?.startFrame ?? 0;
      const endFrame =
        chBeats[chBeats.length - 1]?.timing?.endFrame ?? startFrame + 90;
      return {
        chapterIndex: idx,
        chapterId: ch.chapterId,
        startFrame,
        endFrame,
        frames: Math.max(1, endFrame - startFrame),
      };
    });
  }, [hydratedBundle]);

  // Draw current frame onto 16:9 Canvas
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !hydratedBundle) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    drawDeepDiveFrame(ctx, hydratedBundle.script, currentFrame, {
      width: canvas.width,
      height: canvas.height,
      theme: videoTheme,
      forceQuoteFallback,
      totalFrames: hydratedBundle.totalFrames,
    });
  }, [hydratedBundle, currentFrame, videoTheme, forceQuoteFallback]);

  const cancelSpeech = useCallback(() => {
    try {
      if ('speechSynthesis' in window) {
        window.speechSynthesis.cancel();
      }
    } catch {
      // Ignore
    }
    lastSpokenBeatRef.current = null;
  }, []);

  const revokeAudioUrl = useCallback(() => {
    if (activeChapterUrlRef.current) {
      URL.revokeObjectURL(activeChapterUrlRef.current);
      activeChapterUrlRef.current = null;
    }
    activeAudioChapterIdxRef.current = -1;
  }, []);

  const stopPlayback = useCallback(() => {
    setIsPlaying(false);
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (audioElRef.current) {
      audioElRef.current.pause();
    }
    revokeAudioUrl();
    cancelSpeech();
  }, [cancelSpeech, revokeAudioUrl]);

  const speakBeatIfNeeded = useCallback(
    (frame: number) => {
      if (!webSpeechEnabled || audioRecords.length > 0 || !hydratedBundle) return;
      const idx = findBeatIndexAtFrame(hydratedBundle.script.beats, frame);
      const beat = hydratedBundle.script.beats[idx];
      if (!beat || lastSpokenBeatRef.current === beat.beatId) return;
      try {
        if (!('speechSynthesis' in window)) return;
        window.speechSynthesis.cancel();
        const u = new SpeechSynthesisUtterance(beat.spokenText);
        u.lang = 'ja-JP';
        u.rate = Math.min(2.0, 1.04 * playbackSpeed);
        u.pitch = beat.speaker === 'kai' ? 0.94 : 1.12;
        lastSpokenBeatRef.current = beat.beatId;
        window.speechSynthesis.speak(u);
      } catch {
        // Ignore
      }
    },
    [webSpeechEnabled, audioRecords.length, hydratedBundle, playbackSpeed]
  );

  const playbackSpeedRef = useRef<number>(playbackSpeed);
  useEffect(() => {
    playbackSpeedRef.current = playbackSpeed;
    if (audioElRef.current) {
      audioElRef.current.playbackRate = playbackSpeed;
    }
  }, [playbackSpeed]);

  const speakBeatIfNeededRef = useRef(speakBeatIfNeeded);
  useEffect(() => {
    speakBeatIfNeededRef.current = speakBeatIfNeeded;
  }, [speakBeatIfNeeded]);

  useEffect(() => {
    if (!webSpeechEnabled && typeof window.speechSynthesis !== 'undefined') {
      window.speechSynthesis.cancel();
    }
  }, [webSpeechEnabled]);

  useEffect(() => {
    return () => {
      stopPlayback();
    };
  }, [stopPlayback]);

  const playAudioChapterAt = useCallback(
    async (chapterIdx: number, offsetRatio = 0) => {
      const rec = audioRecords.find((r) => r.chapterIndex === chapterIdx);
      const audio = audioElRef.current;
      if (!rec || !audio) return false;
      revokeAudioUrl();
      const url = URL.createObjectURL(rec.blob);
      activeChapterUrlRef.current = url;
      activeAudioChapterIdxRef.current = chapterIdx;
      audio.src = url;
      audio.playbackRate = playbackSpeedRef.current;

      await new Promise<void>((resolve) => {
        const onLoaded = () => {
          audio.removeEventListener('loadedmetadata', onLoaded);
          resolve();
        };
        audio.addEventListener('loadedmetadata', onLoaded);
        window.setTimeout(onLoaded, 300);
      });

      if (activeChapterUrlRef.current !== url) return true;
      if (offsetRatio > 0 && Number.isFinite(audio.duration) && audio.duration > 0) {
        audio.currentTime = Math.min(audio.duration - 0.05, audio.duration * offsetRatio);
      }
      if (activeChapterUrlRef.current !== url) return true;
      await audio.play();
      return true;
    },
    [audioRecords, revokeAudioUrl]
  );

  const startFrameTimerLoop = useCallback(
    (fromFrame: number, stopAtFrame?: number) => {
      if (!hydratedBundle) return;
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      activeAudioChapterIdxRef.current = -1;
      lastTickRef.current = performance.now();
      let localFrame = fromFrame;
      speakBeatIfNeededRef.current(localFrame);

      const tick = (now: number) => {
        const fps = hydratedBundle.script.episodeMeta.fps || 30;
        const dt = Math.min(0.1, Math.max(0, (now - lastTickRef.current) / 1000));
        lastTickRef.current = now;
        localFrame += dt * fps * playbackSpeedRef.current;

        if (typeof stopAtFrame === 'number' && localFrame >= stopAtFrame) {
          const resumeCh = chapterFrameRanges.find((r) => r.startFrame >= stopAtFrame);
          if (resumeCh && audioRecords.some((a) => a.chapterIndex === resumeCh.chapterIndex)) {
            rafRef.current = null;
            setCurrentFrame(resumeCh.startFrame);
            void playAudioChapterAt(resumeCh.chapterIndex, 0).then((ok) => {
              if (!ok) startFrameTimerLoop(resumeCh.startFrame);
            }).catch(() => startFrameTimerLoop(resumeCh.startFrame));
            return;
          }
        }

        if (localFrame >= hydratedBundle.totalFrames) {
          setCurrentFrame(hydratedBundle.totalFrames - 1);
          stopPlayback();
          return;
        }
        setCurrentFrame(localFrame);
        speakBeatIfNeededRef.current(localFrame);
        rafRef.current = requestAnimationFrame(tick);
      };
      rafRef.current = requestAnimationFrame(tick);
    },
    [hydratedBundle, chapterFrameRanges, audioRecords, playAudioChapterAt, stopPlayback]
  );

  // Playback loop (supports both real synthesized chapterAudio blobs AND frame-timer / Web Speech)
  const startPlaybackFromFrame = useCallback(
    async (startAtFrame: number) => {
      if (!hydratedBundle) return;
      const safeStart =
        startAtFrame >= hydratedBundle.totalFrames - 2 ? 0 : Math.max(0, startAtFrame);
      setCurrentFrame(safeStart);
      setIsPlaying(true);

      const chRange =
        chapterFrameRanges.find((r) => safeStart >= r.startFrame && safeStart < r.endFrame) ||
        chapterFrameRanges[0];
      if (audioRecords.length > 0 && chRange) {
        const ratio = (safeStart - chRange.startFrame) / Math.max(1, chRange.frames);
        try {
          const ok = await playAudioChapterAt(chRange.chapterIndex, ratio);
          if (ok) return;
        } catch {
          // Fall back to frame timer for this chapter
        }
        startFrameTimerLoop(safeStart, chRange.endFrame);
        return;
      }

      startFrameTimerLoop(safeStart);
    },
    [
      hydratedBundle,
      audioRecords.length,
      chapterFrameRanges,
      playAudioChapterAt,
      startFrameTimerLoop,
    ]
  );

  // Sync audio timeupdate & ended events to virtual 30fps frame counter
  useEffect(() => {
    const audio = audioElRef.current;
    if (!audio) return;

    const onTimeUpdate = () => {
      if (!isPlaying || activeAudioChapterIdxRef.current < 0) return;
      const range = chapterFrameRanges.find(
        (r) => r.chapterIndex === activeAudioChapterIdxRef.current
      );
      if (!range) return;
      const dur = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 1;
      const ratio = Math.max(0, Math.min(1, audio.currentTime / dur));
      setCurrentFrame(range.startFrame + ratio * range.frames);
    };

    const onEnded = () => {
      const nextCh = activeAudioChapterIdxRef.current + 1;
      if (nextCh < chapterFrameRanges.length) {
        const nextRange = chapterFrameRanges[nextCh];
        void playAudioChapterAt(nextCh, 0)
          .then((ok) => {
            if (!ok && nextRange) {
              startFrameTimerLoop(nextRange.startFrame, nextRange.endFrame);
            }
          })
          .catch(() => {
            if (nextRange) {
              startFrameTimerLoop(nextRange.startFrame, nextRange.endFrame);
            } else {
              stopPlayback();
            }
          });
      } else if (hydratedBundle) {
        setCurrentFrame(hydratedBundle.totalFrames - 1);
        stopPlayback();
      }
    };

    audio.addEventListener('timeupdate', onTimeUpdate);
    audio.addEventListener('ended', onEnded);
    return () => {
      audio.removeEventListener('timeupdate', onTimeUpdate);
      audio.removeEventListener('ended', onEnded);
    };
  }, [
    isPlaying,
    chapterFrameRanges,
    playAudioChapterAt,
    startFrameTimerLoop,
    stopPlayback,
    hydratedBundle,
  ]);

  const currentBeatIndex = useMemo(() => {
    if (!hydratedBundle) return 0;
    return findBeatIndexAtFrame(hydratedBundle.script.beats, currentFrame);
  }, [hydratedBundle, currentFrame]);

  const seekToFrame = useCallback(
    (targetFrame: number) => {
      if (!hydratedBundle) return;
      const clamped = Math.max(0, Math.min(hydratedBundle.totalFrames - 1, targetFrame));
      if (isPlaying) {
        stopPlayback();
        void startPlaybackFromFrame(clamped);
      } else {
        setCurrentFrame(clamped);
      }
    },
    [hydratedBundle, isPlaying, stopPlayback, startPlaybackFromFrame]
  );

  const seekToBeat = useCallback(
    (beatIndex: number) => {
      if (!hydratedBundle) return;
      const beats = hydratedBundle.script.beats;
      const clamped = Math.max(0, Math.min(beats.length - 1, beatIndex));
      const startF = beats[clamped]?.timing?.startFrame ?? 0;
      seekToFrame(startF);
    },
    [hydratedBundle, seekToFrame]
  );

  // Keyboard shortcuts
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const targetEl = e.target as HTMLElement | null;
      const tag = targetEl?.tagName?.toLowerCase() || '';
      if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
      const isInteractive = Boolean(
        targetEl?.closest('button, a[href], summary, [role="button"], [contenteditable="true"]')
      );
      if (e.code === 'Space') {
        if (isInteractive) return;
        e.preventDefault();
        if (isPlaying) stopPlayback();
        else void startPlaybackFromFrame(currentFrame);
      } else if (e.code === 'ArrowRight') {
        if (isInteractive) return;
        e.preventDefault();
        seekToBeat(currentBeatIndex + 1);
      } else if (e.code === 'ArrowLeft') {
        if (isInteractive) return;
        e.preventDefault();
        seekToBeat(currentBeatIndex - 1);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isPlaying, stopPlayback, startPlaybackFromFrame, currentFrame, seekToBeat, currentBeatIndex]);

  const handleStartResearch = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg('');
    if (!keyword.trim()) {
      setErrorMsg('集中調査するキーワードを入力してください。');
      return;
    }
    const parsedSeed = seedTabId ? Number.parseInt(seedTabId, 10) : undefined;
    if (Number.isFinite(parsedSeed)) {
      const matchedTab = readableTabs.find((t) => t.id === parsedSeed);
      const tabUrl =
        matchedTab?.url ||
        (await chrome.tabs
          .get(parsedSeed!)
          .then((t) => t.url || '')
          .catch(() => ''));
      if (tabUrl && /^https?:\/\//i.test(tabUrl)) {
        const permOk = await ensureHostPermissionsForUrls([tabUrl]);
        if (!permOk) {
          setErrorMsg(
            '選択した参照シードタブへの読み取り権限が許可されませんでした。権限を許可するか「指定なし」を選択してください。'
          );
          return;
        }
      }
    }
    const res = (await chrome.runtime.sendMessage({
      type: 'START_DEEP_DIVE_GENERATION',
      keyword: keyword.trim(),
      focusAngle: focusAngle.trim() || undefined,
      seedTabId: Number.isFinite(parsedSeed) ? parsedSeed : undefined,
    } satisfies RuntimeRequest)) as { ok?: boolean; error?: string };

    if (!res?.ok) {
      setErrorMsg(res?.error || 'Deep Dive 生成を開始できませんでした。');
      return;
    }
    setIsGenerating(true);
    setGenMessage(`「${keyword.trim()}」の Stage 1 技術調査を開始しました...`);
    setGenProgress(8);
  };

  const handleCreateSample = async () => {
    setErrorMsg('');
    const res = (await chrome.runtime.sendMessage({
      type: 'CREATE_DEMO_DEEP_DIVE',
    } satisfies RuntimeRequest)) as { ok?: boolean; episodeId?: string; error?: string };
    if (!res?.ok) {
      setErrorMsg(res?.error || 'サンプル作成に失敗しました。');
      return;
    }
    await refreshAll(res.episodeId);
    showToast('MCP Streamable HTTP (2026-07-28) サンプル解説動画を読み込みました');
  };

  const handleDeleteEpisode = async (episodeId: string) => {
    stopPlayback();
    await chrome.runtime.sendMessage({
      type: 'DELETE_EPISODE',
      episodeId,
    } satisfies RuntimeRequest);
    showToast('Deep Dive エピソードを削除しました');
    await refreshAll();
  };

  const handleApplyJson = async () => {
    if (!selectedEpisode) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(jsonDraft);
    } catch (err) {
      setJsonStatus({
        ok: false,
        text: `JSON構文エラー: ${err instanceof Error ? err.message : String(err)}`,
      });
      return;
    }
    const check = validateSceneScript(parsed);
    if (!check.ok) {
      setJsonStatus({ ok: false, text: `スキーマエラー: ${check.issues[0]}` });
      return;
    }
    const res = (await chrome.runtime.sendMessage({
      type: 'SAVE_DEEP_DIVE_SCENESCRIPT',
      episodeId: selectedEpisode.id,
      sceneScript: check.data,
    } satisfies RuntimeRequest)) as {
      ok?: boolean;
      error?: string;
      totalFrames?: number;
    };
    if (!res?.ok) {
      setJsonStatus({ ok: false, text: res?.error || '保存に失敗しました。' });
      return;
    }
    await refreshAll(selectedEpisode.id);
    setJsonStatus({
      ok: true,
      text: `保存・反映完了 · ${check.data.beats.length} beats / ${res.totalFrames ?? 0} frames`,
    });
    showToast('SceneScript JSON を検証して反映しました');
  };

  const handleSynthesizeAudio = async () => {
    if (!selectedEpisode || isGenerating || isExporting) return;
    setErrorMsg('');
    setIsGenerating(true);
    setGenMessage('TTS音声合成を開始しています...');
    setGenProgress(5);
    try {
      const res = (await chrome.runtime.sendMessage({
        type: 'SYNTHESIZE_DEEP_DIVE_AUDIO',
        episodeId: selectedEpisode.id,
      } satisfies RuntimeRequest)) as { ok?: boolean; error?: string };
      if (!res?.ok) {
        throw new Error(res?.error || 'TTS音声合成の開始に失敗しました');
      }
    } catch (err) {
      setIsGenerating(false);
      setGenMessage('');
      setGenProgress(null);
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleExportMp4 = async () => {
    if (!selectedEpisode || !hydratedBundle || isExporting) return;
    setErrorMsg('');
    setIsExporting(true);
    setExportMsg('5シーン解説動画 (MP4) を準備中...');
    try {
      const scriptWithTheme: SceneScript = {
        ...hydratedBundle.script,
        episodeMeta: { ...hydratedBundle.script.episodeMeta, theme: videoTheme },
      };
      const out = await renderDeepDiveToMp4(
        selectedEpisode,
        scriptWithTheme,
        (m) => setExportMsg(m),
        { forceQuoteFallback }
      );
      const url = URL.createObjectURL(out.blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = out.fileName;
      a.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 5000);
      if (audioRecords.length === 0) {
        showToast(
          `無音MP4を書き出しました (${out.fileName}) — 音声入りにするには「TTS音声を合成」を実行してください`
        );
      } else {
        showToast(`音声入りMP4を書き出しました (${out.fileName})`);
      }
    } catch (err) {
      setErrorMsg(`MP4書き出しエラー: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setIsExporting(false);
      setExportMsg('');
    }
  };

  const handleExportThumbnail = async () => {
    if (!hydratedBundle || isExporting) return;
    setErrorMsg('');
    setIsExporting(true);
    try {
      const scriptWithTheme: SceneScript = {
        ...hydratedBundle.script,
        episodeMeta: { ...hydratedBundle.script.episodeMeta, theme: videoTheme },
      };
      const { blob, fileName } = await renderDeepDiveThumbnailPng(scriptWithTheme, {
        forceQuoteFallback,
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = fileName;
      a.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 5000);
      showToast(`サムネイルPNGを保存しました (${fileName})`);
    } catch (err) {
      setErrorMsg(`サムネイルエラー: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setIsExporting(false);
    }
  };

  const handleAutoPublish = async (platforms: ('youtube' | 'x')[]) => {
    if (!selectedEpisode || isExporting || publishStatus?.running) return;
    setErrorMsg('');
    try {
      const permUrls: string[] = [];
      if (platforms.includes('youtube')) {
        permUrls.push(buildYouTubeStudioUploadUrl(settings.publish.youtubeChannelIdOrUrl));
      }
      if (platforms.includes('x')) {
        permUrls.push('https://x.com/');
      }
      if (!(await ensureHostPermissionsForUrls(permUrls))) {
        throw new Error('投稿先サイトへのアクセスが許可されませんでした。');
      }
      const isFullAuto = settings.publish.autoPublishMode !== 'manual_confirm';
      const res = (await chrome.runtime.sendMessage({
        type: 'AUTO_PUBLISH_EPISODE',
        episodeId: selectedEpisode.id,
        platforms,
        autoSubmit: isFullAuto,
      } satisfies RuntimeRequest)) as {
        ok?: boolean;
        error?: string;
        status?: PublishPipelineStatus;
      };
      if (!res?.ok) throw new Error(res?.error || '自動公開を開始できませんでした。');
      if (res.status) setPublishStatus(res.status);
      showToast('Deep Dive 解説動画の自動公開パイプラインを開始しました');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handlePatchTheme = async (theme: AppThemeId) => {
    setSettings((prev) => ({ ...prev, theme }));
    await chrome.runtime
      .sendMessage({ type: 'UPDATE_SETTINGS', settings: { theme } } satisfies RuntimeRequest)
      .catch(() => {});
  };

  const youtubeDescriptionText = useMemo(() => {
    if (!hydratedBundle) return '';
    return buildDeepDiveYoutubeDescription(hydratedBundle.script);
  }, [hydratedBundle]);

  const activeBeat = hydratedBundle?.script.beats[currentBeatIndex];
  const progressPct = hydratedBundle
    ? Math.min(100, (currentFrame / Math.max(1, hydratedBundle.totalFrames)) * 100)
    : 0;

  return (
    <div className="dd-shell">
      <audio ref={audioElRef} preload="auto" style={{ display: 'none' }} />

      <header className="dd-header">
        <div className="dd-brand">
          <span className="dd-led" aria-hidden="true" />
          <h1 className="dd-title">
            <span>agentCast</span>
            <span className="dd-mode-tag">deep dive video studio</span>
            <span className="dd-mode-tag">
              v{typeof __AGENTCAST_VERSION__ !== 'undefined' ? __AGENTCAST_VERSION__ : '0.11.0'}
            </span>
          </h1>
        </div>

        <div className="dd-header-tools">
          <span className="dd-sidepanel-hint">
            音声ポッドキャストはサイドパネルから並行して操作できます
          </span>
          <div className="dd-theme-dots" role="radiogroup" aria-label="テーマ切替">
            {APP_THEMES.map((t) => {
              const isAct = (settings.theme || 'braun') === t.id;
              return (
                <button
                  key={t.id}
                  type="button"
                  role="radio"
                  aria-checked={isAct}
                  className={`dd-theme-dot ${isAct ? 'is-active' : ''}`}
                  style={{ background: t.swatchBg }}
                  title={`${t.name} (${t.labelJa})`}
                  onClick={() => void handlePatchTheme(t.id)}
                >
                  <span className="dd-theme-dot-core" style={{ background: t.swatchAccent }} />
                </button>
              );
            })}
          </div>
        </div>
      </header>

      {(toastMsg || exportMsg || publishStatus?.running || errorMsg) && (
        <div className="dd-banners">
          {toastMsg && <div className="dd-banner is-ok">{toastMsg}</div>}
          {exportMsg && <div className="dd-banner">{exportMsg}</div>}
          {publishStatus?.running && (
            <div className="dd-banner">
              <span>{publishStatus.message || '自動投稿を実行中...'}</span>
              <button
                type="button"
                className="dd-btn"
                onClick={() =>
                  void chrome.runtime.sendMessage({
                    type: 'CANCEL_PUBLISH_PIPELINE',
                  } satisfies RuntimeRequest)
                }
              >
                中止
              </button>
            </div>
          )}
          {errorMsg && (
            <div className="dd-banner is-error" role="alert">
              <span>{errorMsg}</span>
              <button type="button" className="dd-btn" onClick={() => setErrorMsg('')}>
                閉じる
              </button>
            </div>
          )}
        </div>
      )}

      <main className="dd-layout">
        {/* Left Column: Keyword Deep Research Form & Library */}
        <aside style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <form className="dd-card" onSubmit={(e) => void handleStartResearch(e)}>
            <div className="dd-section-label">
              <span>new keyword deep dive</span>
              <span>2-stage pipeline</span>
            </div>

            <div className="dd-field">
              <label className="dd-label" htmlFor="dd-keyword">
                集中調査キーワード
              </label>
              <input
                id="dd-keyword"
                className="dd-input"
                placeholder="例: MCP Streamable HTTP / eBPF XDP / Durable Objects"
                value={keyword}
                onChange={(e) => setKeyword(e.target.value)}
                disabled={isGenerating}
              />
            </div>

            <div className="dd-field">
              <label className="dd-label" htmlFor="dd-angle">
                深堀り観点（任意）
              </label>
              <input
                id="dd-angle"
                className="dd-input"
                placeholder="例: 内部プロトコルとコード差分、本番運用の罠"
                value={focusAngle}
                onChange={(e) => setFocusAngle(e.target.value)}
                disabled={isGenerating}
              />
            </div>

            <div className="dd-field">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <label className="dd-label" htmlFor="dd-seed-tab">
                  参照シードタブ添付（任意）
                </label>
                <button
                  type="button"
                  className="dd-btn"
                  style={{ padding: '2px 8px', fontSize: 11 }}
                  onClick={() => void refreshTabs()}
                >
                  一覧更新
                </button>
              </div>
              <select
                id="dd-seed-tab"
                className="dd-select"
                value={seedTabId}
                onChange={(e) => setSeedTabId(e.target.value)}
                disabled={isGenerating}
              >
                <option value="">指定なし（AIによる一次ソース調査のみ）</option>
                {readableTabs.map((t) => (
                  <option key={t.id} value={String(t.id)}>
                    {t.title.slice(0, 46)}
                  </option>
                ))}
              </select>
            </div>

            <button
              type="submit"
              className="dd-btn dd-btn-primary"
              disabled={isGenerating || !keyword.trim()}
            >
              {isGenerating ? '2段階調査・動画を生成中...' : '集中調査して解説動画を生成'}
            </button>

            {isGenerating && (
              <div className="dd-progress-wrap" role="status">
                <div style={{ fontSize: 12, fontWeight: 500 }}>
                  {genMessage || '調査・台本合成を実行中...'}
                </div>
                <div className="dd-progress-bar">
                  <div
                    className="dd-progress-fill"
                    style={{
                      width: `${typeof genProgress === 'number' ? Math.max(6, Math.min(100, genProgress)) : 18}%`,
                    }}
                  />
                </div>
              </div>
            )}

            <button
              type="button"
              className="dd-btn"
              disabled={isGenerating}
              onClick={() => void handleCreateSample()}
            >
              サンプル解説動画を再生成 (MCP 2026-07-28)
            </button>
          </form>

          <section className="dd-card">
            <div className="dd-section-label">
              <span>deep dive library</span>
              <span>{episodes.length} episodes</span>
            </div>

            {episodes.length === 0 ? (
              <p style={{ margin: 0, fontSize: 12, color: 'var(--text-secondary)' }}>
                まだ Deep Dive 解説動画がありません。上のフォームからキーワードを入力して生成してください。
              </p>
            ) : (
              <div className="dd-episode-list">
                {episodes.map((ep) => {
                  const isSel = selectedEpisode?.id === ep.id;
                  return (
                    <div
                      key={ep.id}
                      className={`dd-ep-item ${isSel ? 'is-selected' : ''}`}
                      onClick={() => setSelectedEpisodeId(ep.id)}
                    >
                      <div className="dd-ep-title">{ep.title}</div>
                      <div className="dd-ep-meta">
                        <span>
                          {ep.status === 'ready'
                            ? `${Math.floor((ep.totalDurationSec || 0) / 60)}:${String(
                                (ep.totalDurationSec || 0) % 60
                              ).padStart(2, '0')}`
                            : ep.statusDetail || ep.status}
                        </span>
                        <button
                          type="button"
                          className="dd-btn"
                          style={{ padding: '2px 7px', fontSize: 11 }}
                          onClick={(ev) => {
                            ev.stopPropagation();
                            void handleDeleteEpisode(ep.id);
                          }}
                        >
                          削除
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </aside>

        {/* Right Column: 16:9 Canvas Stage + Transport + 4-Tab Workbench */}
        <section className="dd-studio-col">
          <div className="dd-canvas-chassis">
            <canvas
              ref={canvasRef}
              width={1920}
              height={1080}
              className="dd-video-canvas"
            />
          </div>

          {hydratedBundle && (
            <>
              <div className="dd-transport">
                <div
                  className="dd-scrub"
                  title="クリックして任意のフレームへシーク"
                  onClick={(e) => {
                    const rect = e.currentTarget.getBoundingClientRect();
                    const ratio = Math.max(
                      0,
                      Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width))
                    );
                    seekToFrame(Math.floor(ratio * hydratedBundle.totalFrames));
                  }}
                >
                  <div className="dd-scrub-rail">
                    <div
                      className="dd-scrub-fill"
                      style={{ width: `${progressPct.toFixed(2)}%` }}
                    />
                  </div>
                  {chapterFrameRanges.slice(1).map((r) => (
                    <span
                      key={r.chapterId}
                      className="dd-scrub-tick"
                      style={{
                        left: `${((r.startFrame / hydratedBundle.totalFrames) * 100).toFixed(2)}%`,
                      }}
                    />
                  ))}
                </div>

                <div className="dd-transport-row">
                  <div className="dd-btn-group">
                    <button
                      type="button"
                      className="dd-btn"
                      onClick={() => seekToBeat(currentBeatIndex - 1)}
                    >
                      前 Beat
                    </button>
                    <button
                      type="button"
                      className="dd-btn dd-btn-primary"
                      onClick={() => {
                        if (isPlaying) stopPlayback();
                        else void startPlaybackFromFrame(currentFrame);
                      }}
                    >
                      {isPlaying ? '一時停止' : '再生'}
                    </button>
                    <button
                      type="button"
                      className="dd-btn"
                      onClick={() => seekToBeat(currentBeatIndex + 1)}
                    >
                      次 Beat
                    </button>
                    <select
                      className="dd-select"
                      style={{ width: 'auto' }}
                      value={String(playbackSpeed)}
                      onChange={(e) => {
                        const next = Number.parseFloat(e.target.value) || 1.0;
                        setPlaybackSpeed(next);
                        if (audioElRef.current) audioElRef.current.playbackRate = next;
                      }}
                      aria-label="再生速度"
                    >
                      {SPEED_OPTIONS.map((sp) => (
                        <option key={sp} value={String(sp)}>
                          {sp.toFixed(2).replace(/\.00$/, '.0')}x
                        </option>
                      ))}
                    </select>
                    <span className="dd-readout">
                      beat {currentBeatIndex + 1}/{hydratedBundle.script.beats.length} ·{' '}
                      {activeBeat?.visual.sceneType || 'arch_flow'} ·{' '}
                      {formatMmSsFromFrames(currentFrame)} /{' '}
                      {formatMmSsFromFrames(hydratedBundle.totalFrames)}
                    </span>
                  </div>

                  <div className="dd-btn-group">
                    <button
                      type="button"
                      className={`dd-btn ${videoTheme === 'paper_light' ? 'is-active' : ''}`}
                      onClick={() =>
                        setVideoTheme((t) =>
                          t === 'dark_chassis' ? 'paper_light' : 'dark_chassis'
                        )
                      }
                    >
                      盤面: {videoTheme === 'dark_chassis' ? 'Dark' : 'Paper'}
                    </button>
                    <button
                      type="button"
                      className={`dd-btn ${forceQuoteFallback ? 'is-active' : ''}`}
                      onClick={() => setForceQuoteFallback((v) => !v)}
                    >
                      Quote Fallback
                    </button>
                    <button
                      type="button"
                      className={`dd-btn ${audioRecords.length === 0 ? 'dd-btn-primary' : ''}`}
                      disabled={isGenerating || isExporting}
                      onClick={() => void handleSynthesizeAudio()}
                      title="設定中のクラウドTTS (Gemini / OpenAI) で全チャプターの音声を合成し、MP4に埋め込み可能にします"
                    >
                      {audioRecords.length > 0
                        ? `TTS音声: ${audioRecords.length}/${selectedEpisode.chapters.length} (再合成)`
                        : `TTS音声を合成 (0/${selectedEpisode.chapters.length})`}
                    </button>
                    {audioRecords.length === 0 && (
                      <button
                        type="button"
                        className={`dd-btn ${webSpeechEnabled ? 'is-active' : ''}`}
                        onClick={() => {
                          setWebSpeechEnabled((v) => {
                            if (v) cancelSpeech();
                            return !v;
                          });
                        }}
                      >
                        Web Speech音声: {webSpeechEnabled ? 'ON' : 'OFF'}
                      </button>
                    )}
                  </div>
                </div>

                <div
                  className="dd-transport-row"
                  style={{
                    paddingTop: 8,
                    borderTop: '1px solid var(--line-subtle)',
                  }}
                >
                  <div className="dd-btn-group">
                    <button
                      type="button"
                      className="dd-btn dd-btn-primary"
                      disabled={isExporting}
                      onClick={() => void handleExportMp4()}
                    >
                      MP4解説動画を保存
                    </button>
                    <button
                      type="button"
                      className="dd-btn"
                      disabled={isExporting}
                      onClick={() => void handleExportThumbnail()}
                    >
                      サムネイルPNG保存
                    </button>
                  </div>

                  <div className="dd-btn-group">
                    <button
                      type="button"
                      className="dd-btn"
                      disabled={isExporting || Boolean(publishStatus?.running)}
                      onClick={() => void handleAutoPublish(['youtube'])}
                    >
                      YouTube 公開
                    </button>
                    <button
                      type="button"
                      className="dd-btn"
                      disabled={isExporting || Boolean(publishStatus?.running)}
                      onClick={() => void handleAutoPublish(['x'])}
                    >
                      X 投稿
                    </button>
                    <button
                      type="button"
                      className="dd-btn"
                      disabled={isExporting || Boolean(publishStatus?.running)}
                      onClick={() => void handleAutoPublish(['youtube', 'x'])}
                    >
                      YouTube + X 自動公開
                    </button>
                  </div>
                </div>
              </div>

              <div className="dd-workbench">
                <div className="dd-wb-tabs" role="tablist">
                  <button
                    type="button"
                    role="tab"
                    className={`dd-wb-tab ${wbTab === 'beats' ? 'is-active' : ''}`}
                    onClick={() => setWbTab('beats')}
                  >
                    1. beats &amp; 5画面タイムライン
                  </button>
                  <button
                    type="button"
                    role="tab"
                    className={`dd-wb-tab ${wbTab === 'dossier' ? 'is-active' : ''}`}
                    onClick={() => setWbTab('dossier')}
                  >
                    2. stage 1 技術調査 dossier
                  </button>
                  <button
                    type="button"
                    role="tab"
                    className={`dd-wb-tab ${wbTab === 'json' ? 'is-active' : ''}`}
                    onClick={() => setWbTab('json')}
                  >
                    3. live scenescript json
                  </button>
                  <button
                    type="button"
                    role="tab"
                    className={`dd-wb-tab ${wbTab === 'youtube' ? 'is-active' : ''}`}
                    onClick={() => setWbTab('youtube')}
                  >
                    4. youtube 概要欄・チャプター
                  </button>
                </div>

                <div className="dd-wb-body">
                  {wbTab === 'beats' && (
                    <div className="dd-beat-list">
                      {hydratedBundle.script.beats.map((b, idx) => {
                        const ch = hydratedBundle.script.chapters.find(
                          (c) => c.chapterId === b.chapterId
                        );
                        return (
                          <button
                            key={b.beatId}
                            type="button"
                            className={`dd-beat-row ${idx === currentBeatIndex ? 'is-current' : ''}`}
                            onClick={() => seekToBeat(idx)}
                          >
                            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                              <span className="dd-mono-badge">
                                ch{ch?.indexLabel || '--'} · {b.speaker}
                              </span>
                              <span className="dd-mono-badge">{b.visual.sceneType}</span>
                            </div>
                            <div>
                              <div style={{ fontSize: 13, marginBottom: 4 }}>{b.spokenText}</div>
                              <div style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                                字幕: {b.subtitleText}
                              </div>
                            </div>
                            <div
                              style={{
                                fontFamily: 'var(--font-mono)',
                                fontSize: 11,
                                color: 'var(--text-secondary)',
                                textAlign: 'right',
                              }}
                            >
                              <div>{formatMmSsFromFrames(b.timing?.startFrame ?? 0)}</div>
                              <div>
                                {b.timing?.startFrame ?? 0}–{b.timing?.endFrame ?? 0}f
                              </div>
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  )}

                  {wbTab === 'dossier' && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                        <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                          Stage 1 で生成された一次ソース技術調査 Dossier（Stage 2 SceneScript の事実根拠）
                        </span>
                        <button
                          type="button"
                          className="dd-btn"
                          onClick={() => {
                            void navigator.clipboard
                              .writeText(activeRecord?.dossierMarkdown || '')
                              .then(() => showToast('Dossier Markdown をコピーしました'));
                          }}
                        >
                          Markdownをコピー
                        </button>
                      </div>
                      <textarea
                        className="dd-code-area"
                        readOnly
                        value={activeRecord?.dossierMarkdown || 'Dossier データがありません。'}
                      />
                    </div>
                  )}

                  {wbTab === 'json' && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                      <div className="dd-transport-row">
                        <span className="dd-readout">
                          {jsonStatus ? jsonStatus.text : 'ready'}
                        </span>
                        <div className="dd-btn-group">
                          <button
                            type="button"
                            className="dd-btn dd-btn-primary"
                            onClick={() => void handleApplyJson()}
                          >
                            検証して反映・保存
                          </button>
                          <button
                            type="button"
                            className="dd-btn"
                            onClick={() => {
                              void navigator.clipboard
                                .writeText(jsonDraft)
                                .then(() => showToast('SceneScript JSON をコピーしました'));
                            }}
                          >
                            JSONをコピー
                          </button>
                        </div>
                      </div>
                      <textarea
                        className="dd-code-area"
                        spellCheck={false}
                        value={jsonDraft}
                        onChange={(e) => setJsonDraft(e.target.value)}
                      />
                    </div>
                  )}

                  {wbTab === 'youtube' && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                        <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                          30fps ハイドレーション結果から自動算出された YouTube チャプター＆参照リンク概要欄
                        </span>
                        <button
                          type="button"
                          className="dd-btn"
                          onClick={() => {
                            void navigator.clipboard
                              .writeText(youtubeDescriptionText)
                              .then(() => showToast('YouTube 概要欄をコピーしました'));
                          }}
                        >
                          概要欄をコピー
                        </button>
                      </div>
                      <textarea
                        className="dd-code-area"
                        readOnly
                        value={youtubeDescriptionText}
                      />
                    </div>
                  )}
                </div>
              </div>
            </>
          )}
        </section>
      </main>
    </div>
  );
}
