'use client';

import {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from 'react';
import { Maximize2, Music2, Play } from 'lucide-react';
import { computeRowWipePercents, findActiveLyric } from '@/lib/lrc-parser';
import {
  hasThaiScript,
  splitBalancedLyricLines,
  type BalancedTextLine,
} from '@/lib/lyric-line-wrap';
import type { PlaybackClockStore } from '@/lib/audio/playback-clock-store';
import {
  createYoutubeDriftSyncState,
  evaluateYoutubeDriftSync,
} from '@/lib/audio/youtube-sync';
import { detectDeviceAudioProfile } from '@/lib/ai/tablet-capability';
import {
  clampLyricsFontScale,
  resolveLyricsFontFamily,
  type LyricsAlignmentMode,
  type LyricsFontId,
  type QueueItem,
  type QueueMode,
  type SyncedLine,
} from '@/lib/types';
import {
  FullscreenMixerDrawer,
  FullscreenSearchOverlay,
  FullscreenUpNextShelf,
  type FullscreenMixerControlProps,
  type FullscreenSearchControlProps,
} from './FullscreenOverlays';
import { PlayerControlBar } from './PlayerControlBar';

export interface StagePlayerHandle {
  ytPlay: () => void;
  ytPause: () => void;
  ytSeek: (sec: number) => void;
  ytGetCurrentTime: () => number;
  ytSetVolume: (vol: number) => void;
  ytFadeOutAndMute: (durationMs?: number) => void;
  toggleFullscreen: () => void;
}

interface StagePlayerProps {
  title: string;
  artist: string;
  thumbnailUrl?: string | null;
  youtubeId: string | null;
  mode: QueueMode;
  isPlaying: boolean;
  hasAudioLoaded: boolean;
  clockStore: PlaybackClockStore;
  durationSec: number;
  masterVolume: number;
  tempoRate: number;
  lyrics: SyncedLine[];
  showLyricsOverlay: boolean;
  syncOffsetMs: number;
  lyricsMode?: LyricsAlignmentMode | null;
  isRealigningLyrics?: boolean;
  canRealignLyrics?: boolean;
  syncSavedToCloud?: boolean;
  currentLyricsText?: string;
  lyricsFont?: LyricsFontId;
  lyricsCustomFont?: string;
  lyricsFontScale?: number;
  onLyricsFontScaleChange?: (scale: number) => void;
  mvIntroEndSec?: number;
  statusBanner?: string | null;
  onPlayPause: () => void;
  onSeek: (sec: number) => void;
  onSkipNext: () => void;
  onMasterVolumeChange: (val: number) => void;
  onToggleLyricsOverlay: () => void;
  onAdjustSyncOffset: (deltaMs: number) => void;
  onResetSyncOffset: () => void;
  onSyncFirstLineHere?: () => void;
  onAiRealignLyrics?: (customLyrics?: string, mode?: 'concert' | 'whisper') => void;
  onSkipMvIntro?: () => void;
  onFullscreenChange?: (isFs: boolean) => void;
  onExternalDuration?: (durationSec: number) => void;
  onExternalPlayStateChange?: (isPlaying: boolean) => void;
  onYoutubeEnded?: () => void;
  upcomingQueue?: QueueItem[];
  cachedKeys?: Set<string>;
  onPlayQueueItem?: (queueItemId: string) => void;
  onExitAndOpenAddSong?: () => void;
  onExitAndOpenVoiceStudio?: () => void;
  onExitAndOpenQr?: () => void;
  mixerProps?: FullscreenMixerControlProps;
  fullscreenSearchProps?: FullscreenSearchControlProps;
  miniMode?: boolean;
  onRestoreFromMini?: () => void;
  autoPlayRequestId?: number;
}

declare global {
  interface Window {
    YT?: {
      Player: new (
        el: HTMLElement | string,
        opts: {
          videoId?: string;
          playerVars?: Record<string, number | string>;
          events?: {
            onReady?: (e: { target: YTPlayerInstance }) => void;
            onStateChange?: (e: { data: number }) => void;
            onApiChange?: (e: { target: YTPlayerInstance }) => void;
          };
        }
      ) => YTPlayerInstance;
    };
    onYouTubeIframeAPIReady?: () => void;
  }
}

interface YTPlayerInstance {
  loadVideoById: (id: string, startSeconds?: number) => void;
  cueVideoById: (id: string, startSeconds?: number) => void;
  playVideo: () => void;
  pauseVideo: () => void;
  seekTo: (sec: number, allowSeekAhead?: boolean) => void;
  getCurrentTime: () => number;
  getDuration: () => number;
  getPlayerState: () => number;
  mute: () => void;
  unMute: () => void;
  setVolume?: (volume: number) => void;
  setPlaybackRate: (rate: number) => void;
  unloadModule?: (moduleName: string) => void;
  setOption?: (moduleName: string, option: string, value: unknown) => void;
  destroy: () => void;
}

function disableYouTubeCaptions(player: YTPlayerInstance | null): void {
  if (!player) return;
  try {
    player.setOption?.('captions', 'track', {});
    player.setOption?.('cc', 'track', {});
    player.unloadModule?.('captions');
    player.unloadModule?.('cc');
  } catch {
    // Captions module may not be loaded yet
  }
}

function formatClock(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const total = Math.floor(sec);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

const LYRIC_TEXT_SHADOW: CSSProperties = {
  textShadow: '0 2px 8px rgba(0,0,0,0.92), 0 0 2px rgba(0,0,0,0.95)',
};

type LyricViewKind = 'empty' | 'intro' | 'line' | 'countdown' | 'break' | 'wait';

interface LyricDiscreteState {
  kind: LyricViewKind;
  activeIndex: number;
  nextIndex: number;
  countdownSec: number | null;
}

function computeDiscreteState(
  lyrics: SyncedLine[],
  timeSec: number,
  syncOffsetMs: number,
  mvIntroEndSec: number
): LyricDiscreteState {
  if (mvIntroEndSec > 3 && timeSec < mvIntroEndSec - 0.5) {
    return {
      kind: 'intro',
      activeIndex: -1,
      nextIndex: -1,
      countdownSec: Math.max(1, Math.ceil(mvIntroEndSec - timeSec)),
    };
  }
  const active = findActiveLyric(lyrics, timeSec, syncOffsetMs);
  if (active.line) {
    return {
      kind: 'line',
      activeIndex: active.activeIndex,
      nextIndex: active.nextLine ? active.activeIndex + 1 : -1,
      countdownSec: null,
    };
  }
  if (active.nextLine) {
    const nextIndex = active.activeIndex < 0 ? 0 : active.activeIndex + 1;
    const rem = active.nextLineStartsInSec;
    if (rem !== null && rem <= 4.0) {
      return {
        kind: 'countdown',
        activeIndex: active.activeIndex,
        nextIndex,
        countdownSec: Math.max(1, Math.ceil(rem)),
      };
    }
    if (active.isInstrumentalBreak) {
      return {
        kind: 'break',
        activeIndex: active.activeIndex,
        nextIndex,
        countdownSec: rem !== null ? Math.max(1, Math.ceil(rem)) : null,
      };
    }
    return {
      kind: 'wait',
      activeIndex: active.activeIndex,
      nextIndex,
      countdownSec: rem !== null && rem > 1 ? Math.ceil(rem) : null,
    };
  }
  return { kind: 'empty', activeIndex: -1, nextIndex: -1, countdownSec: null };
}

interface KaraokeLyricsOverlayProps {
  clockStore: PlaybackClockStore;
  lyrics: SyncedLine[];
  syncOffsetMs: number;
  mvIntroEndSec: number;
  isFullscreen: boolean;
  lyricsBottomClass: string;
  lyricsFont?: LyricsFontId;
  lyricsCustomFont?: string;
  lyricsFontScale?: number;
  onSkipMvIntro?: () => void;
}

/**
 * Isolated 60fps Karaoke Lyrics Overlay:
 * - React state ONLY updates when the active lyric line index (or 1Hz countdown) changes.
 * - Between line changes, drives the orange karaoke wipe by mutating `clipPath` directly
 *   on GPU-cheap 2-layer DOM refs — ZERO React re-renders per frame!
 */
const KaraokeLyricsOverlay = memo(function KaraokeLyricsOverlay({
  clockStore,
  lyrics,
  syncOffsetMs,
  mvIntroEndSec,
  isFullscreen,
  lyricsBottomClass,
  lyricsFont = 'plex_looped',
  lyricsCustomFont = '',
  lyricsFontScale = 1.0,
  onSkipMvIntro,
}: KaraokeLyricsOverlayProps) {
  const safeScale = clampLyricsFontScale(lyricsFontScale);
  const lyricFontFamily = useMemo(
    () => resolveLyricsFontFamily(lyricsFont, lyricsCustomFont),
    [lyricsFont, lyricsCustomFont]
  );
  const maxLyricUnits = Math.max(
    18,
    Math.round((isFullscreen ? 36 : 28) / Math.max(1, safeScale))
  );
  const overlayRefs = useRef<Array<HTMLSpanElement | null>>([]);
  const lastTimeRef = useRef(clockStore.getSnapshot().currentTimeSec);

  const [view, setView] = useState<LyricDiscreteState>(() =>
    computeDiscreteState(
      lyrics,
      clockStore.getSnapshot().currentTimeSec,
      syncOffsetMs,
      mvIntroEndSec
    )
  );

  const viewRef = useRef(view);
  viewRef.current = view;

  const activeLine =
    view.kind === 'line' && view.activeIndex >= 0 && view.activeIndex < lyrics.length
      ? lyrics[view.activeIndex]
      : null;

  const nextLine =
    view.nextIndex >= 0 && view.nextIndex < lyrics.length ? lyrics[view.nextIndex] : null;

  const balancedTextLines: BalancedTextLine[] = useMemo(() => {
    if (!activeLine) return [];
    return splitBalancedLyricLines(activeLine.text, maxLyricUnits);
  }, [activeLine, maxLyricUnits]);

  const balancedRowsRef = useRef(balancedTextLines);
  balancedRowsRef.current = balancedTextLines;
  const activeLineRef = useRef(activeLine);
  activeLineRef.current = activeLine;

  const applyClipWipe = useCallback(
    (timeSec: number, line: SyncedLine | null, rows: BalancedTextLine[]) => {
      if (!line || rows.length === 0) return;
      const active = findActiveLyric(lyrics, timeSec, syncOffsetMs);
      const percents = computeRowWipePercents(
        line,
        rows,
        timeSec,
        syncOffsetMs,
        active.lineProgress
      );
      for (let i = 0; i < rows.length; i++) {
        const el = overlayRefs.current[i];
        if (!el) continue;
        const pct = Math.max(0, Math.min(100, percents[i] ?? 0));
        const rightInset = Math.max(0, 100 - pct);
        el.style.clipPath = `inset(0 ${rightInset.toFixed(2)}% 0 0)`;
      }
    },
    [lyrics, syncOffsetMs]
  );

  // Immediately sync clipPath right after a new lyric line mounts (no 1-frame 0% flash)
  useLayoutEffect(() => {
    if (view.kind === 'line' && activeLine) {
      applyClipWipe(lastTimeRef.current, activeLine, balancedTextLines);
    }
  }, [view.kind, view.activeIndex, activeLine, balancedTextLines, applyClipWipe]);

  // Subscribe directly to the PlaybackClockStore at 60fps
  useEffect(() => {
    const handleFrame = (timeSec: number) => {
      lastTimeRef.current = timeSec;
      const next = computeDiscreteState(lyrics, timeSec, syncOffsetMs, mvIntroEndSec);
      const cur = viewRef.current;

      if (
        next.kind !== cur.kind ||
        next.activeIndex !== cur.activeIndex ||
        next.nextIndex !== cur.nextIndex ||
        next.countdownSec !== cur.countdownSec
      ) {
        viewRef.current = next;
        setView(next);
        return;
      }

      // Same active line -> mutate DOM clipPath directly (ZERO React render!)
      if (next.kind === 'line') {
        applyClipWipe(timeSec, activeLineRef.current, balancedRowsRef.current);
      }
    };

    handleFrame(clockStore.getSnapshot().currentTimeSec);
    return clockStore.subscribeFrame((timeSec) => {
      handleFrame(timeSec);
    });
  }, [clockStore, lyrics, syncOffsetMs, mvIntroEndSec, applyClipWipe]);

  if (view.kind === 'empty') return null;

  const activeLineIsThai = activeLine ? hasThaiScript(activeLine.text) : false;

  return (
    <div
      className={`pointer-events-none absolute inset-x-0 z-20 flex flex-col items-center justify-end px-4 pb-1 text-center transition-all duration-300 ${lyricsBottomClass}`}
    >
      {view.kind === 'intro' ? (
        <div className="pointer-events-auto flex flex-wrap items-center justify-center gap-2.5 rounded-xl border border-amber-400/35 bg-black/80 px-4 py-2">
          <span className="text-xs font-medium text-amber-200">
            ช่วงเกริ่นนำ MV (เริ่มร้องที่ {formatClock(mvIntroEndSec)} • อีก {view.countdownSec ?? 1} วิ)
          </span>
          {onSkipMvIntro && (
            <button
              type="button"
              onClick={onSkipMvIntro}
              className="min-h-[36px] rounded-lg bg-[#ff5a1f] px-3 py-1 text-xs font-bold text-white hover:bg-[#ff6d38]"
            >
              ข้ามเกริ่นนำ →
            </button>
          )}
        </div>
      ) : view.kind === 'line' && activeLine ? (
        <div className="max-w-[94%] space-y-1.5 rounded-xl bg-black/75 px-5 py-2.5">
          <p
            lang={activeLineIsThai ? 'th' : 'en'}
            style={{
              ...LYRIC_TEXT_SHADOW,
              fontFamily: lyricFontFamily,
              fontSize: isFullscreen
                ? `calc(clamp(2.25rem, 4.35vw, 4.25rem) * ${safeScale})`
                : `calc(clamp(1.5rem, 2.85vw, 2.55rem) * ${safeScale})`,
            }}
            className="font-bold leading-snug tracking-normal"
          >
            {balancedTextLines.map((row, rowIdx) => (
              <span key={`line-${rowIdx}`} className="block">
                <span className="relative inline-block">
                  <span className="text-white/95">{row.text}</span>
                  <span
                    ref={(el) => {
                      overlayRefs.current[rowIdx] = el;
                    }}
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-0 text-[#ff8c3a]"
                    style={{
                      clipPath: 'inset(0 100% 0 0)',
                      willChange: 'clip-path',
                    }}
                  >
                    {row.text}
                  </span>
                </span>
              </span>
            ))}
          </p>

          {nextLine && (
            <p
              lang={hasThaiScript(nextLine.text) ? 'th' : 'en'}
              style={{
                ...LYRIC_TEXT_SHADOW,
                fontFamily: lyricFontFamily,
                fontSize: isFullscreen
                  ? `calc(clamp(1.35rem, 2.25vw, 2.05rem) * ${safeScale})`
                  : `calc(clamp(0.95rem, 1.55vw, 1.35rem) * ${safeScale})`,
              }}
              className="font-medium leading-snug text-slate-200/90"
            >
              {nextLine.text}
            </p>
          )}
        </div>
      ) : nextLine ? (
        <div className="max-w-4xl rounded-xl border border-white/12 bg-black/75 px-5 py-2.5">
          {view.kind === 'countdown' ? (
            <div className="mb-1 flex items-center justify-center gap-2">
              <span className="text-xs font-bold text-[#ff8c3a]">เตรียมร้อง...</span>
              <span className="inline-flex items-center gap-1.5 font-mono-tech text-xs font-bold text-amber-200">
                {[3, 2, 1].map((dot) => {
                  const rem = view.countdownSec ?? 0;
                  const lit = rem <= dot && rem >= 1;
                  return (
                    <span
                      key={dot}
                      className={`flex h-5 w-5 items-center justify-center rounded-full text-xs transition ${
                        lit ? 'bg-[#ff5a1f] text-white' : 'bg-white/15 text-slate-400'
                      }`}
                    >
                      {dot}
                    </span>
                  );
                })}
              </span>
            </div>
          ) : view.kind === 'break' ? (
            <p className="text-xs font-medium text-cyan-300">
              ท่อนดนตรี — รอเข้าท่อนถัดไป
              {view.countdownSec !== null ? ` (อีก ${view.countdownSec} วิ)` : ''}
            </p>
          ) : (
            <p className="text-xs text-amber-300">
              เตรียมร้อง
              {view.countdownSec !== null ? ` (อีก ${view.countdownSec} วิ)` : '...'}
            </p>
          )}
          <p
            style={{
              ...LYRIC_TEXT_SHADOW,
              fontFamily: lyricFontFamily,
              fontSize: isFullscreen
                ? `calc(clamp(1.7rem, 2.8vw, 2.5rem) * ${safeScale})`
                : `calc(clamp(1.15rem, 1.9vw, 1.6rem) * ${safeScale})`,
            }}
            className={`mt-0.5 font-semibold leading-snug ${
              view.kind === 'countdown' ? 'text-white' : 'text-slate-200/90'
            }`}
          >
            {nextLine.text}
          </p>
        </div>
      ) : null}
    </div>
  );
});

export const StagePlayer = memo(
  forwardRef<StagePlayerHandle, StagePlayerProps>(function StagePlayer(
    {
      title,
      artist,
      thumbnailUrl,
      youtubeId,
      mode,
      isPlaying,
      hasAudioLoaded,
      clockStore,
      durationSec,
      masterVolume,
      tempoRate,
      lyrics,
      showLyricsOverlay,
      syncOffsetMs,
      lyricsMode = null,
      isRealigningLyrics = false,
      canRealignLyrics = false,
      syncSavedToCloud = false,
      currentLyricsText = '',
      lyricsFont = 'plex_looped',
      lyricsCustomFont = '',
      lyricsFontScale = 1.0,
      onLyricsFontScaleChange,
      mvIntroEndSec = 0,
      statusBanner,
      onPlayPause,
      onSeek,
      onSkipNext,
      onMasterVolumeChange,
      onToggleLyricsOverlay,
      onAdjustSyncOffset,
      onResetSyncOffset,
      onSyncFirstLineHere,
      onAiRealignLyrics,
      onSkipMvIntro,
      onFullscreenChange,
      onExternalDuration,
      onExternalPlayStateChange,
      onYoutubeEnded,
      upcomingQueue = [],
      cachedKeys,
      onPlayQueueItem,
      onExitAndOpenAddSong,
      onExitAndOpenVoiceStudio,
      onExitAndOpenQr,
      mixerProps,
      fullscreenSearchProps,
      miniMode = false,
      onRestoreFromMini,
      autoPlayRequestId = 0,
    },
    ref
  ) {
    const stageRootRef = useRef<HTMLElement | null>(null);
    const ytHostRef = useRef<HTMLDivElement | null>(null);
    const ytPlayerRef = useRef<YTPlayerInstance | null>(null);
    const ytReadyRef = useRef(false);
    const loadedVideoIdRef = useRef<string | null>(null);
    const autoPlayRequestIdRef = useRef(autoPlayRequestId);
    const lastHandledAutoPlayIdRef = useRef(0);
    const onExternalDurationRef = useRef(onExternalDuration);
    const onExternalPlayStateRef = useRef(onExternalPlayStateChange);
    const onEndedRef = useRef(onYoutubeEnded);
    const onFsChangeRef = useRef(onFullscreenChange);
    const lastReportedDurRef = useRef(0);
    const lastReportedPlayingRef = useRef<boolean | null>(null);
    const stemAudioMasterRef = useRef(hasAudioLoaded && mode === 'stem_ai');
    const isPlayingPropRef = useRef(isPlaying);
    const durationSecRef = useRef(durationSec);
    const masterVolumeRef = useRef(masterVolume);
    const prevNonZeroVolRef = useRef(90);
    const driftSyncStateRef = useRef(createYoutubeDriftSyncState());
    const lastAppliedRateRef = useRef(1);
    const handoffGraceUntilRef = useRef(0);
    const ytFadeTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
    const isMobileOrTabletRef = useRef(false);

    useEffect(() => {
      isMobileOrTabletRef.current = detectDeviceAudioProfile().isMobileOrTablet;
    }, []);

    const [isFullscreen, setIsFullscreen] = useState(false);
    const [fsControlsVisible, setFsControlsVisible] = useState(true);
    const [fsUpNextOpen, setFsUpNextOpen] = useState(false);
    const [fsUpNextPinned, setFsUpNextPinned] = useState(false);
    const [fsUpNextDismissedForPause, setFsUpNextDismissedForPause] = useState(false);
    const [fsMixerOpen, setFsMixerOpen] = useState(false);
    const [fsSearchOpen, setFsSearchOpen] = useState(false);
    const [fsSyncPopoverOpen, setFsSyncPopoverOpen] = useState(false);

    const isFullscreenRef = useRef(isFullscreen);
    const fsUpNextOpenRef = useRef(fsUpNextOpen);
    const fsMixerOpenRef = useRef(fsMixerOpen);
    const fsSearchOpenRef = useRef(fsSearchOpen);
    const fsSyncPopoverOpenRef = useRef(fsSyncPopoverOpen);
    const fsHoveringUiRef = useRef(false);
    const fsHideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    onExternalDurationRef.current = onExternalDuration;
    onExternalPlayStateRef.current = onExternalPlayStateChange;
    onEndedRef.current = onYoutubeEnded;
    onFsChangeRef.current = onFullscreenChange;
    autoPlayRequestIdRef.current = autoPlayRequestId;
    stemAudioMasterRef.current = hasAudioLoaded && mode === 'stem_ai';
    isPlayingPropRef.current = isPlaying;
    durationSecRef.current = durationSec;
    masterVolumeRef.current = masterVolume;
    if (masterVolume > 0) prevNonZeroVolRef.current = masterVolume;
    isFullscreenRef.current = isFullscreen;
    fsUpNextOpenRef.current = fsUpNextOpen;
    fsMixerOpenRef.current = fsMixerOpen;
    fsSearchOpenRef.current = fsSearchOpen;
    fsSyncPopoverOpenRef.current = fsSyncPopoverOpen;

    const pushExternalYoutubeClock = useCallback(
      (cur: number, dur: number, playingNow: boolean) => {
        clockStore.setExternalClock(cur, dur, playingNow);
        if (dur > 0 && Math.abs(dur - lastReportedDurRef.current) >= 0.5) {
          lastReportedDurRef.current = dur;
          onExternalDurationRef.current?.(dur);
        }
        if (lastReportedPlayingRef.current !== playingNow) {
          lastReportedPlayingRef.current = playingNow;
          onExternalPlayStateRef.current?.(playingNow);
        }
      },
      [clockStore]
    );

  const scheduleFsAutoHide = useCallback(() => {
    if (fsHideTimerRef.current) {
      clearTimeout(fsHideTimerRef.current);
      fsHideTimerRef.current = null;
    }
    if (!isFullscreenRef.current) return;
    if (
      !isPlayingPropRef.current ||
      fsUpNextOpenRef.current ||
      fsMixerOpenRef.current ||
      fsSearchOpenRef.current ||
      fsSyncPopoverOpenRef.current ||
      fsHoveringUiRef.current
    ) {
      return;
    }
    fsHideTimerRef.current = setTimeout(() => {
      if (
        isFullscreenRef.current &&
        isPlayingPropRef.current &&
        !fsUpNextOpenRef.current &&
        !fsMixerOpenRef.current &&
        !fsSearchOpenRef.current &&
        !fsSyncPopoverOpenRef.current &&
        !fsHoveringUiRef.current
      ) {
        setFsControlsVisible(false);
      }
    }, 3000);
  }, []);

  const wakeFsControls = useCallback(() => {
    setFsControlsVisible(true);
    scheduleFsAutoHide();
  }, [scheduleFsAutoHide]);

  // Synchronize Fullscreen auto-hide & paused Up Next shelf behavior
  useEffect(() => {
    if (!isFullscreen) {
      if (fsHideTimerRef.current) {
        clearTimeout(fsHideTimerRef.current);
        fsHideTimerRef.current = null;
      }
      fsHoveringUiRef.current = false;
      setFsControlsVisible(true);
      setFsUpNextOpen(false);
      setFsUpNextPinned(false);
      setFsUpNextDismissedForPause(false);
      setFsMixerOpen(false);
      setFsSearchOpen(false);
      setFsSyncPopoverOpen(false);
      return;
    }

    if (!isPlaying) {
      setFsControlsVisible(true);
      if (fsHideTimerRef.current) {
        clearTimeout(fsHideTimerRef.current);
        fsHideTimerRef.current = null;
      }
      if (upcomingQueue.length > 0 && !fsUpNextDismissedForPause) {
        setFsUpNextOpen(true);
      }
      return;
    }

    // Playing in fullscreen
    setFsUpNextDismissedForPause(false);
    if (!fsUpNextPinned) {
      setFsUpNextOpen(false);
    }
    scheduleFsAutoHide();
  }, [
    isFullscreen,
    isPlaying,
    upcomingQueue.length,
    fsUpNextPinned,
    fsUpNextDismissedForPause,
    scheduleFsAutoHide,
  ]);

  useEffect(() => {
    if (!isFullscreen) return;
    if (fsUpNextOpen || fsMixerOpen || fsSearchOpen || fsSyncPopoverOpen) {
      setFsControlsVisible(true);
      if (fsHideTimerRef.current) {
        clearTimeout(fsHideTimerRef.current);
        fsHideTimerRef.current = null;
      }
    } else {
      scheduleFsAutoHide();
    }
  }, [isFullscreen, fsUpNextOpen, fsMixerOpen, fsSearchOpen, fsSyncPopoverOpen, scheduleFsAutoHide]);

  useEffect(() => {
    return () => {
      if (fsHideTimerRef.current) clearTimeout(fsHideTimerRef.current);
      if (ytFadeTimerRef.current) clearInterval(ytFadeTimerRef.current);
    };
  }, []);

  const handleToggleFsUpNext = useCallback(() => {
    setFsUpNextOpen((prev) => {
      const next = !prev;
      setFsUpNextPinned(next && isPlayingPropRef.current);
      if (!next && !isPlayingPropRef.current) {
        setFsUpNextDismissedForPause(true);
      }
      return next;
    });
    wakeFsControls();
  }, [wakeFsControls]);

  const handleHideFsUpNext = useCallback(() => {
    setFsUpNextOpen(false);
    setFsUpNextPinned(false);
    if (!isPlayingPropRef.current) {
      setFsUpNextDismissedForPause(true);
    }
    wakeFsControls();
  }, [wakeFsControls]);

  const handleToggleFsMixer = useCallback(() => {
    setFsMixerOpen((prev) => !prev);
    setFsSearchOpen(false);
    wakeFsControls();
  }, [wakeFsControls]);

  const handleToggleFsSearch = useCallback(() => {
    setFsSearchOpen((prev) => {
      const next = !prev;
      if (next) {
        setFsUpNextOpen(false);
        setFsMixerOpen(false);
      }
      return next;
    });
    wakeFsControls();
  }, [wakeFsControls]);

  const handleOpenInFullscreenSearch = useCallback(() => {
    if (fullscreenSearchProps) {
      setFsUpNextOpen(false);
      setFsMixerOpen(false);
      setFsSearchOpen(true);
      wakeFsControls();
      return;
    }
    onExitAndOpenAddSong?.();
  }, [fullscreenSearchProps, onExitAndOpenAddSong, wakeFsControls]);

  // YouTube-style Keyboard Shortcuts in Fullscreen
  useEffect(() => {
    if (!isFullscreen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;

      if (e.code === 'Space' || e.key === 'k' || e.key === 'K') {
        e.preventDefault();
        onPlayPause();
        wakeFsControls();
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        onSeek(Math.max(0, clockStore.getSnapshot().currentTimeSec - 5));
        wakeFsControls();
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        const maxDur = durationSecRef.current > 0 ? durationSecRef.current : 9999;
        onSeek(Math.min(maxDur, clockStore.getSnapshot().currentTimeSec + 5));
        wakeFsControls();
      } else if (e.key === 'c' || e.key === 'C') {
        onToggleLyricsOverlay();
        wakeFsControls();
      } else if (e.key === 'q' || e.key === 'Q') {
        handleToggleFsUpNext();
      } else if (e.key === 'x' || e.key === 'X') {
        handleToggleFsMixer();
      } else if ((e.key === 's' || e.key === 'S' || e.key === '/') && fullscreenSearchProps) {
        e.preventDefault();
        handleToggleFsSearch();
      } else if (e.key === 'm' || e.key === 'M') {
        const nextVol = masterVolumeRef.current > 0 ? 0 : prevNonZeroVolRef.current || 90;
        onMasterVolumeChange(nextVol);
        wakeFsControls();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    isFullscreen,
    onPlayPause,
    onSeek,
    onToggleLyricsOverlay,
    onMasterVolumeChange,
    handleToggleFsUpNext,
    handleToggleFsMixer,
    handleToggleFsSearch,
    fullscreenSearchProps,
    wakeFsControls,
    clockStore,
  ]);

  const toggleFullscreen = useCallback(async () => {
    const el = stageRootRef.current as
      | (HTMLElement & { webkitRequestFullscreen?: () => Promise<void> | void })
      | null;
    if (!el) return;
    const doc = document as Document & {
      webkitFullscreenElement?: Element | null;
      webkitExitFullscreen?: () => Promise<void> | void;
    };
    try {
      if (!document.fullscreenElement && !doc.webkitFullscreenElement) {
        if (el.requestFullscreen) await el.requestFullscreen();
        else if (el.webkitRequestFullscreen) await el.webkitRequestFullscreen();
      } else {
        if (document.exitFullscreen) await document.exitFullscreen();
        else if (doc.webkitExitFullscreen) await doc.webkitExitFullscreen();
      }
    } catch {
      // ignore if user/browser blocks fullscreen
    }
  }, []);

  useImperativeHandle(
    ref,
    () => ({
      ytPlay: () => {
        if (ytPlayerRef.current && ytReadyRef.current) {
          try {
            ytPlayerRef.current.playVideo();
          } catch {
            // ignore
          }
        }
      },
      ytPause: () => {
        if (ytPlayerRef.current && ytReadyRef.current) {
          try {
            ytPlayerRef.current.pauseVideo();
          } catch {
            // ignore
          }
        }
      },
      ytSeek: (sec: number) => {
        if (ytPlayerRef.current && ytReadyRef.current) {
          try {
            const now = Date.now();
            const nextState = createYoutubeDriftSyncState(now);
            nextState.lastSeekAtMs = now;
            driftSyncStateRef.current = nextState;
            ytPlayerRef.current.seekTo(Math.max(0, sec), true);
          } catch {
            // ignore
          }
        }
      },
      ytGetCurrentTime: () => {
        if (ytPlayerRef.current && ytReadyRef.current) {
          try {
            return ytPlayerRef.current.getCurrentTime?.() ?? 0;
          } catch {
            return 0;
          }
        }
        return 0;
      },
      ytSetVolume: (vol: number) => {
        if (ytPlayerRef.current && ytReadyRef.current) {
          try {
            ytPlayerRef.current.setVolume?.(Math.max(0, Math.min(100, Math.round(vol))));
          } catch {
            // ignore
          }
        }
      },
      ytFadeOutAndMute: (durationMs = 160) => {
        if (ytFadeTimerRef.current) {
          clearInterval(ytFadeTimerRef.current);
          ytFadeTimerRef.current = null;
        }
        handoffGraceUntilRef.current = Date.now() + 900;
        const player = ytPlayerRef.current;
        if (!player || !ytReadyRef.current) return;
        const startVol = Math.max(0, Math.min(100, Math.round(masterVolumeRef.current || 90)));
        // iOS/iPadOS & mobile WebKit ignore YT setVolume(); mute immediately to avoid audio double-echo!
        if (isMobileOrTabletRef.current || durationMs <= 20 || startVol <= 0) {
          try {
            player.mute();
          } catch {
            // ignore
          }
          return;
        }
        const steps = 5;
        const stepMs = Math.max(16, Math.round(durationMs / steps));
        let step = 0;
        ytFadeTimerRef.current = setInterval(() => {
          step += 1;
          const p = ytPlayerRef.current;
          if (!p || !ytReadyRef.current) {
            if (ytFadeTimerRef.current) clearInterval(ytFadeTimerRef.current);
            ytFadeTimerRef.current = null;
            return;
          }
          try {
            if (step >= steps) {
              p.mute();
              p.setVolume?.(startVol);
              if (ytFadeTimerRef.current) clearInterval(ytFadeTimerRef.current);
              ytFadeTimerRef.current = null;
            } else {
              const nextVol = Math.max(0, Math.round(startVol * (1 - step / steps)));
              p.setVolume?.(nextVol);
            }
          } catch {
            if (ytFadeTimerRef.current) clearInterval(ytFadeTimerRef.current);
            ytFadeTimerRef.current = null;
          }
        }, stepMs);
      },
      toggleFullscreen: () => {
        void toggleFullscreen();
      },
    }),
    [toggleFullscreen]
  );

  // Track Fullscreen state (keeps Karaoke Lyrics + Unified Control Bar inside fullscreen!)
  useEffect(() => {
    const onFsChange = () => {
      const fsEl =
        document.fullscreenElement ||
        (document as Document & { webkitFullscreenElement?: Element | null })
          .webkitFullscreenElement;
      const next = Boolean(fsEl);
      setIsFullscreen(next);
      onFsChangeRef.current?.(next);
    };
    document.addEventListener('fullscreenchange', onFsChange);
    document.addEventListener('webkitfullscreenchange', onFsChange);
    return () => {
      document.removeEventListener('fullscreenchange', onFsChange);
      document.removeEventListener('webkitfullscreenchange', onFsChange);
    };
  }, []);

  // Mount & switch YouTube IFrame imperatively inside ytHostRef (chromeless `controls: 0` = ZERO competing bars!)
  useEffect(() => {
    if (typeof window === 'undefined') return;

    if (!youtubeId) {
      if (ytPlayerRef.current) {
        try {
          ytPlayerRef.current.destroy();
        } catch {
          // ignore
        }
        ytPlayerRef.current = null;
      }
      ytReadyRef.current = false;
      loadedVideoIdRef.current = null;
      if (ytHostRef.current) ytHostRef.current.innerHTML = '';
      return;
    }

    const applyAudioRouting = (player: YTPlayerInstance) => {
      if (stemAudioMasterRef.current) player.mute();
      else player.unMute();
    };

    const mountOrSwitch = () => {
      if (!ytHostRef.current || !window.YT?.Player) return;

      // Switch song immediately on existing ready player
      if (ytPlayerRef.current && ytReadyRef.current) {
        if (loadedVideoIdRef.current !== youtubeId) {
          loadedVideoIdRef.current = youtubeId;
          applyAudioRouting(ytPlayerRef.current);
          const wantsAutoPlay = autoPlayRequestIdRef.current > lastHandledAutoPlayIdRef.current;
          if (stemAudioMasterRef.current && !isPlayingPropRef.current) {
            ytPlayerRef.current.cueVideoById(youtubeId, 0);
          } else {
            if (wantsAutoPlay && !stemAudioMasterRef.current) {
              lastHandledAutoPlayIdRef.current = autoPlayRequestIdRef.current;
            }
            ytPlayerRef.current.loadVideoById(youtubeId, 0);
          }
          disableYouTubeCaptions(ytPlayerRef.current);
        }
        return;
      }

      if (ytPlayerRef.current) {
        try {
          ytPlayerRef.current.destroy();
        } catch {
          // ignore
        }
        ytPlayerRef.current = null;
      }
      ytHostRef.current.innerHTML = '';
      const mountDiv = document.createElement('div');
      mountDiv.style.width = '100%';
      mountDiv.style.height = '100%';
      ytHostRef.current.appendChild(mountDiv);

      loadedVideoIdRef.current = youtubeId;
      ytReadyRef.current = false;

      const wantsAutoPlayOnMount =
        autoPlayRequestIdRef.current > lastHandledAutoPlayIdRef.current &&
        !stemAudioMasterRef.current;

      ytPlayerRef.current = new window.YT.Player(mountDiv, {
        videoId: youtubeId,
        playerVars: {
          autoplay: wantsAutoPlayOnMount ? 1 : 0,
          controls: 0, // Unified bottom control bar + click-to-play overlay = 100% synced, zero competing bars!
          cc_load_policy: 0,
          enablejsapi: 1,
          disablekb: 1,
          fs: 0,
          iv_load_policy: 3,
          rel: 0,
          modestbranding: 1,
          playsinline: 1,
        },
        events: {
          onReady: (ev) => {
            ytReadyRef.current = true;
            applyAudioRouting(ev.target);
            disableYouTubeCaptions(ev.target);
            if (stemAudioMasterRef.current) {
              if (isPlayingPropRef.current) {
                const snap = clockStore.getSnapshot();
                const now = Date.now();
                driftSyncStateRef.current = createYoutubeDriftSyncState(now);
                if (snap.clockAdvancing && snap.currentTimeSec > 1.5) {
                  driftSyncStateRef.current.lastSeekAtMs = now;
                  ev.target.seekTo(snap.currentTimeSec, true);
                }
                ev.target.playVideo();
              } else {
                ev.target.pauseVideo();
              }
            } else if (autoPlayRequestIdRef.current > lastHandledAutoPlayIdRef.current) {
              lastHandledAutoPlayIdRef.current = autoPlayRequestIdRef.current;
              try {
                ev.target.playVideo();
              } catch {
                // ignore if browser blocks unmuted autoplay prior to user gesture
              }
            }
            const dur = ev.target.getDuration?.() ?? 0;
            if (dur > 0 && !stemAudioMasterRef.current) {
              pushExternalYoutubeClock(
                ev.target.getCurrentTime?.() ?? 0,
                dur,
                ev.target.getPlayerState?.() === 1
              );
            }
          },
          onApiChange: (ev) => {
            // YouTube attaches the captions/cc module asynchronously after onReady; strip it immediately
            disableYouTubeCaptions(ev.target);
          },
          onStateChange: (ev) => {
            disableYouTubeCaptions(ytPlayerRef.current);
            // Enforce strict lockstep when 4-stem Web Audio is master clock:
            // never let YouTube silently play ahead while Web Audio is paused!
            if (stemAudioMasterRef.current && ytPlayerRef.current) {
              ytPlayerRef.current.mute();
              if (!isPlayingPropRef.current && ev.data === 1) {
                ytPlayerRef.current.pauseVideo();
                ytPlayerRef.current.seekTo(clockStore.getSnapshot().currentTimeSec, true);
              }
              return;
            }
            // Non-stem mode (before AI finishes or Karaoke Direct)
            if (ev.data === 0) {
              onEndedRef.current?.();
            }
            if (ytPlayerRef.current) {
              const playingNow =
                ev.data === 1 || (ev.data === 3 && lastReportedPlayingRef.current === true);
              pushExternalYoutubeClock(
                ytPlayerRef.current.getCurrentTime?.() ?? 0,
                ytPlayerRef.current.getDuration?.() ?? 0,
                playingNow
              );
            }
          },
        },
      });
    };

    if (window.YT?.Player) {
      mountOrSwitch();
      return;
    }

    const existingScript = document.querySelector('script[src="https://www.youtube.com/iframe_api"]');
    if (!existingScript) {
      const tag = document.createElement('script');
      tag.src = 'https://www.youtube.com/iframe_api';
      document.head.appendChild(tag);
    }
    const prevReady = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      prevReady?.();
      mountOrSwitch();
    };
  }, [youtubeId, clockStore, pushExternalYoutubeClock]);

  // Reset cached external duration/playState & drift sync tracker on video switch
  useEffect(() => {
    lastReportedDurRef.current = 0;
    lastReportedPlayingRef.current = null;
    lastAppliedRateRef.current = 1;
    driftSyncStateRef.current = createYoutubeDriftSyncState(Date.now());
  }, [youtubeId]);

  // Trigger YouTube playback immediately when a new autoPlayRequestId arrives on an already-ready player
  useEffect(() => {
    if (
      autoPlayRequestId > lastHandledAutoPlayIdRef.current &&
      ytPlayerRef.current &&
      ytReadyRef.current &&
      !stemAudioMasterRef.current
    ) {
      lastHandledAutoPlayIdRef.current = autoPlayRequestId;
      try {
        ytPlayerRef.current.playVideo();
      } catch {
        // ignore
      }
    }
  }, [autoPlayRequestId, youtubeId, hasAudioLoaded, mode]);

  // Re-sweep and suppress YouTube's built-in captions whenever playback starts or CC overlay toggles
  useEffect(() => {
    if (!ytReadyRef.current || !ytPlayerRef.current) return;
    disableYouTubeCaptions(ytPlayerRef.current);
  }, [showLyricsOverlay, isPlaying, youtubeId]);

  // Poll YouTube clock every 120ms directly into PlaybackClockStore (ZERO root React state updates!)
  useEffect(() => {
    if (!youtubeId || (hasAudioLoaded && mode === 'stem_ai')) return;

    const timer = setInterval(() => {
      const player = ytPlayerRef.current;
      if (!player || !ytReadyRef.current) return;
      try {
        const cur = player.getCurrentTime?.() ?? 0;
        const dur = player.getDuration?.() ?? 0;
        const st = player.getPlayerState?.();
        const playingNow = st === 1 || (st === 3 && lastReportedPlayingRef.current === true);
        pushExternalYoutubeClock(cur, dur, playingNow);
      } catch {
        // ignore transient iframe readiness errors
      }
    }, 120);

    return () => clearInterval(timer);
  }, [youtubeId, hasAudioLoaded, mode, pushExternalYoutubeClock]);

  // Lock YouTube playback strictly to 4-stem Web Audio when loaded
  useEffect(() => {
    const player = ytPlayerRef.current;
    if (!player || !ytReadyRef.current || !youtubeId) return;

    if (hasAudioLoaded && mode === 'stem_ai') {
      const inHandoffGrace = Date.now() < handoffGraceUntilRef.current;
      if (isMobileOrTabletRef.current || !inHandoffGrace) {
        player.mute();
      }
      if (lastAppliedRateRef.current !== tempoRate) {
        lastAppliedRateRef.current = tempoRate;
        try {
          player.setPlaybackRate(tempoRate);
        } catch {
          // ignore unsupported rate
        }
      }
      if (isPlaying) {
        clockStore.syncFromEngine();
        player.mute();
        const now = Date.now();
        driftSyncStateRef.current = createYoutubeDriftSyncState(now);
        const snap = clockStore.getSnapshot();
        const st = player.getPlayerState?.();
        const ytTime = player.getCurrentTime?.() ?? 0;
        player.playVideo();
        // Only perform an immediate catch-up seek if Web Audio clock is genuinely advancing
        // and drift is substantial (>2.0s) — never snap backwards to 0 while YouTube starts!
        if (
          snap.clockAdvancing &&
          Math.abs(ytTime - snap.currentTimeSec) > 2.0 &&
          (st === 1 || snap.currentTimeSec > 2.0)
        ) {
          driftSyncStateRef.current.lastSeekAtMs = now;
          player.seekTo(snap.currentTimeSec, true);
        }
      } else {
        player.pauseVideo();
      }
    } else {
      player.unMute();
      if (lastAppliedRateRef.current !== tempoRate) {
        lastAppliedRateRef.current = tempoRate;
        try {
          player.setPlaybackRate(tempoRate);
        } catch {
          // ignore
        }
      }
    }
  }, [youtubeId, hasAudioLoaded, mode, isPlaying, tempoRate, clockStore]);

  // Safe, loop-proof 1Hz video drift correction while 4-stem Web Audio is master clock
  useEffect(() => {
    if (!youtubeId || !hasAudioLoaded || mode !== 'stem_ai' || !isPlaying) return;

    const timer = setInterval(() => {
      const player = ytPlayerRef.current;
      if (!player || !ytReadyRef.current) return;
      try {
        player.mute();
        const nowMs = Date.now();
        const st = player.getPlayerState?.() ?? -1;
        const ytTime = player.getCurrentTime?.() ?? 0;
        const snap = clockStore.getSnapshot();
        const decision = evaluateYoutubeDriftSync({
          nowMs,
          ytTime,
          ytPlayerState: st,
          targetSec: snap.currentTimeSec,
          durationSec: snap.durationSec || durationSecRef.current,
          clockAdvancing: snap.clockAdvancing,
          isMobileOrTablet: isMobileOrTabletRef.current,
          inHandoffGrace: nowMs < handoffGraceUntilRef.current,
          state: driftSyncStateRef.current,
        });
        if (decision.action === 'play') {
          player.playVideo();
        } else if (decision.action === 'seek') {
          player.seekTo(decision.seekToSec, true);
        }
      } catch {
        // ignore transient iframe errors
      }
    }, 1000);

    return () => clearInterval(timer);
  }, [youtubeId, hasAudioLoaded, mode, isPlaying, clockStore]);

  const canControlPlayback = hasAudioLoaded || Boolean(youtubeId);
  const isMiniActive = miniMode && !isFullscreen;
  const shouldRenderLyrics = showLyricsOverlay && mode === 'stem_ai' && !isMiniActive;
  const fsCursorHidden = isFullscreen && isPlaying && !fsControlsVisible;
  const lyricsBottomClass = !isFullscreen
    ? 'bottom-3'
    : fsUpNextOpen
      ? 'bottom-[260px] sm:bottom-[238px]'
      : fsControlsVisible
        ? 'bottom-24'
        : 'bottom-8';

  return (
    <section
      ref={stageRootRef}
      aria-label="Karaoke Stage Viewport"
      onMouseMove={isFullscreen ? wakeFsControls : undefined}
      onTouchStart={isFullscreen ? wakeFsControls : undefined}
      className={`overflow-hidden bg-black ${
        isFullscreen
          ? `relative h-screen w-screen rounded-none border-0 ${fsCursorHidden ? 'cursor-none' : ''}`
          : isMiniActive
            ? 'rounded-xl border border-white/20'
            : 'rounded-2xl border border-white/10'
      }`}
    >
      {/* Pure, Unobstructed 16:9 MV Canvas (Full edge-to-edge cinema in Fullscreen!) */}
      <div
        className={`relative w-full overflow-hidden bg-black ${
          isFullscreen ? 'h-full' : 'aspect-video max-h-[520px]'
        }`}
      >
        {youtubeId ? (
          <div className="absolute inset-0">
            <div ref={ytHostRef} className="pointer-events-none h-full w-full" />

            {/* Unified Click-to-Play / Double-Click-to-Fullscreen Surface (or Click-to-Restore in Mini-Player) */}
            <button
              type="button"
              onClick={() => {
                if (isMiniActive && onRestoreFromMini) {
                  onRestoreFromMini();
                  return;
                }
                onPlayPause();
                if (isFullscreen) wakeFsControls();
              }}
              onDoubleClick={() => {
                if (isMiniActive && onRestoreFromMini) {
                  onRestoreFromMini();
                  return;
                }
                void toggleFullscreen();
              }}
              disabled={!canControlPlayback && !isMiniActive}
              aria-label={
                isMiniActive
                  ? 'กลับไปหน้าเวทีเต็มจอ'
                  : isPlaying
                    ? 'หยุดวิดีโอชั่วคราว'
                    : 'เล่นวิดีโอ'
              }
              className={`group absolute inset-0 z-10 flex items-center justify-center bg-transparent focus-visible:outline-2 focus-visible:outline-offset-[-4px] focus-visible:outline-[#ff5a1f] ${
                fsCursorHidden ? 'cursor-none' : 'cursor-pointer'
              }`}
            >
              {isMiniActive ? (
                <span className="inline-flex min-h-[36px] items-center gap-1.5 rounded-full bg-black/80 px-3 py-1.5 text-xs font-bold text-white opacity-100 ring-1 ring-white/25 transition [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover:opacity-100">
                  <Maximize2 className="h-3.5 w-3.5 text-[#ff7a2f]" />
                  กลับหน้าเวที
                </span>
              ) : (
                !isPlaying &&
                canControlPlayback && (
                  <span className="flex h-16 w-16 items-center justify-center rounded-full bg-black/70 text-white ring-1 ring-white/25 transition group-hover:scale-105 group-hover:bg-[#ff5a1f]">
                    <Play className="ml-1 h-8 w-8 fill-current" />
                  </span>
                )
              )}
            </button>

            {/* Bottom legibility strip ONLY when our CC karaoke overlay is enabled and has lyrics */}
            {shouldRenderLyrics && lyrics.length > 0 && (
              <div className="pointer-events-none absolute inset-x-0 bottom-0 z-10 h-36 bg-gradient-to-t from-black/80 via-black/30 to-transparent" />
            )}
          </div>
        ) : (
          <div className="absolute inset-0 flex flex-col items-center justify-center bg-[#0d0f15] p-6 text-center">
            <div className="mb-3 flex h-14 w-14 items-center justify-center rounded-2xl bg-white/8 text-[#ff7a2f]">
              <Music2 className="h-7 w-7" />
            </div>
            <p className="text-base font-bold text-white">
              {hasAudioLoaded ? title : 'พร้อมเริ่มเวทีคาราโอเกะ BandBox'}
            </p>
            <p className="mt-1 max-w-md text-xs text-slate-400">
              {hasAudioLoaded
                ? artist || 'กำลังใช้เสียง 5 แทร็กแบบ Real-time'
                : 'ค้นหาเพลงจากแถบด้านบน หรือกด "+ เพิ่มเพลง" ที่คิวทางขวาเพื่อเริ่มร้องได้เลย'}
            </p>
            {isMiniActive && onRestoreFromMini && (
              <button
                type="button"
                onClick={onRestoreFromMini}
                className="mt-3 inline-flex items-center gap-1.5 rounded-full bg-[#ff5a1f] px-3 py-1 text-xs font-bold text-white"
              >
                <Maximize2 className="h-3 w-3" />
                กลับหน้าเวที
              </button>
            )}
          </div>
        )}

        {/* Mini-Player Compact Top Bar (when searching with MV running in corner) */}
        {isMiniActive && (
          <div className="pointer-events-none absolute inset-x-0 bottom-0 z-20 flex items-center justify-between gap-2 bg-gradient-to-t from-black/90 via-black/45 to-transparent px-2.5 pb-2 pt-6">
            <p className="truncate text-[11px] font-semibold text-white">{title || 'กำลังเล่น'}</p>
            <span className="shrink-0 rounded bg-[#ff5a1f]/90 px-1.5 py-0.5 text-[10px] font-bold text-white">
              กำลังเล่น
            </span>
          </div>
        )}

        {/* Auto-Hiding Fullscreen Top Header (fades out after 3s idle like YouTube) */}
        {isFullscreen && (
          <div
            className={`pointer-events-none absolute inset-x-0 top-0 z-20 flex items-start justify-between gap-4 bg-gradient-to-b from-black/80 via-black/35 to-transparent px-6 pb-8 pt-5 transition-all duration-300 ${
              fsControlsVisible ? 'translate-y-0 opacity-100' : '-translate-y-2 opacity-0'
            }`}
          >
            <div className="min-w-0">
              <p className="truncate text-lg font-bold text-white drop-shadow">
                {title || 'BandBox Karaoke Stage'}
              </p>
              <p className="truncate text-xs text-slate-300">{artist}</p>
            </div>
            <div className="hidden shrink-0 items-center gap-2 rounded-full border border-white/12 bg-black/50 px-3 py-1 font-mono-tech text-[11px] text-slate-300 backdrop-blur-sm md:flex">
              <span>Space เล่น/หยุด</span>
              <span>•</span>
              <span>S ค้นหา</span>
              <span>•</span>
              <span>Q คิวถัดไป</span>
              <span>•</span>
              <span>X มิกเซอร์</span>
              <span>•</span>
              <span>C ซับ</span>
            </div>
          </div>
        )}

        {/* Transient Status Toast (only appears briefly on actions) */}
        {statusBanner && !isMiniActive && (
          <div className="pointer-events-none absolute left-1/2 top-4 z-20 -translate-x-1/2 rounded-full border border-white/15 bg-[#12141c]/95 px-4 py-1.5 text-xs font-medium text-slate-100 shadow-lg [@media(pointer:fine)]:backdrop-blur-md">
            {statusBanner}
          </div>
        )}

        {/* Isolated 60fps Synced Karaoke Lyrics Overlay (Direct clipPath ref wipe — ZERO React re-renders per frame!) */}
        {shouldRenderLyrics && (
          <KaraokeLyricsOverlay
            clockStore={clockStore}
            lyrics={lyrics}
            syncOffsetMs={syncOffsetMs}
            mvIntroEndSec={mvIntroEndSec}
            isFullscreen={isFullscreen}
            lyricsBottomClass={lyricsBottomClass}
            lyricsFont={lyricsFont}
            lyricsCustomFont={lyricsCustomFont}
            lyricsFontScale={lyricsFontScale}
            onSkipMvIntro={onSkipMvIntro}
          />
        )}
      </div>

      {/* Fullscreen Up Next 4–6 Preview Cards Shelf (Toggleable & Hideable) */}
      {isFullscreen && fsUpNextOpen && onPlayQueueItem && (
        <FullscreenUpNextShelf
          items={upcomingQueue}
          cachedKeys={cachedKeys}
          onPlayItem={(id) => {
            onPlayQueueItem(id);
            setFsUpNextOpen(false);
            setFsUpNextPinned(false);
          }}
          onHide={handleHideFsUpNext}
          onAddSong={handleOpenInFullscreenSearch}
          onPointerEnter={() => {
            fsHoveringUiRef.current = true;
            wakeFsControls();
          }}
          onPointerLeave={() => {
            fsHoveringUiRef.current = false;
            scheduleFsAutoHide();
          }}
        />
      )}

      {/* Fullscreen Floating Studio Mixer & Pitch/Tempo/AI Voice Drawer */}
      {isFullscreen && fsMixerOpen && mixerProps && (
        <FullscreenMixerDrawer
          {...mixerProps}
          tempoRate={tempoRate}
          engineLoaded={hasAudioLoaded}
          disabled={mode === 'karaoke_direct'}
          onOpenAddSong={handleOpenInFullscreenSearch}
          onOpenVoiceStudio={onExitAndOpenVoiceStudio}
          onOpenQr={onExitAndOpenQr}
          onClose={() => {
            setFsMixerOpen(false);
            wakeFsControls();
          }}
          onPointerEnter={() => {
            fsHoveringUiRef.current = true;
            wakeFsControls();
          }}
          onPointerLeave={() => {
            fsHoveringUiRef.current = false;
            scheduleFsAutoHide();
          }}
        />
      )}

      {/* In-Fullscreen YouTube Music Search Overlay (NEVER exits Fullscreen!) */}
      {isFullscreen && fsSearchOpen && fullscreenSearchProps && (
        <FullscreenSearchOverlay
          {...fullscreenSearchProps}
          onClose={() => {
            setFsSearchOpen(false);
            wakeFsControls();
          }}
          onPointerEnter={() => {
            fsHoveringUiRef.current = true;
            wakeFsControls();
          }}
          onPointerLeave={() => {
            fsHoveringUiRef.current = false;
            scheduleFsAutoHide();
          }}
        />
      )}

      {/* Auto-Hiding Unified Control Bar inside Fullscreen Mode */}
      {isFullscreen && (
        <PlayerControlBar
          embeddedInFullscreen
          hiddenInFullscreen={!fsControlsVisible}
          searchOpen={fsSearchOpen}
          onToggleSearch={fullscreenSearchProps ? handleToggleFsSearch : undefined}
          upNextCount={upcomingQueue.length}
          upNextOpen={fsUpNextOpen}
          onToggleUpNext={handleToggleFsUpNext}
          mixerOpen={fsMixerOpen}
          onToggleMixer={mixerProps ? handleToggleFsMixer : undefined}
          onPointerEnterBar={() => {
            fsHoveringUiRef.current = true;
            wakeFsControls();
          }}
          onPointerLeaveBar={() => {
            fsHoveringUiRef.current = false;
            scheduleFsAutoHide();
          }}
          onSyncPopoverToggle={(open) => {
            setFsSyncPopoverOpen(open);
            if (open) wakeFsControls();
          }}
          title={title}
          artist={artist}
          thumbnailUrl={thumbnailUrl}
          mode={mode}
          hasAudioLoaded={hasAudioLoaded}
          isPlaying={isPlaying}
          canControlPlayback={canControlPlayback}
          clockStore={clockStore}
          durationSec={durationSec}
          masterVolume={masterVolume}
          isFullscreen={isFullscreen}
          showLyricsOverlay={showLyricsOverlay}
          hasLyrics={lyrics.length > 0}
          syncOffsetMs={syncOffsetMs}
          lyricsMode={lyricsMode}
          isRealigningLyrics={isRealigningLyrics}
          canRealignLyrics={canRealignLyrics}
          syncSavedToCloud={syncSavedToCloud}
          currentLyricsText={currentLyricsText}
          lyricsFontScale={lyricsFontScale}
          onLyricsFontScaleChange={onLyricsFontScaleChange}
          onPlayPause={onPlayPause}
          onSeek={onSeek}
          onSkipNext={onSkipNext}
          onMasterVolumeChange={onMasterVolumeChange}
          onToggleFullscreen={() => void toggleFullscreen()}
          onToggleLyricsOverlay={onToggleLyricsOverlay}
          onAdjustSyncOffset={onAdjustSyncOffset}
          onResetSyncOffset={onResetSyncOffset}
          onSyncFirstLineHere={onSyncFirstLineHere}
          onAiRealignLyrics={onAiRealignLyrics}
        />
      )}
    </section>
  );
  })
);
