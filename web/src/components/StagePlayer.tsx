'use client';

import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from 'react';
import { Maximize2, Music2, Play } from 'lucide-react';
import { findActiveLyric } from '@/lib/lrc-parser';
import {
  hasThaiScript,
  shouldInsertSpaceBetween,
  splitBalancedLyricLines,
  splitBalancedWordRows,
} from '@/lib/lyric-line-wrap';
import type { LyricsAlignmentMode, QueueItem, QueueMode, SyncedLine } from '@/lib/types';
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
  currentTimeSec: number;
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
  onAiRealignLyrics?: () => void;
  onSkipMvIntro?: () => void;
  onFullscreenChange?: (isFs: boolean) => void;
  onYoutubeClockTick?: (tick: {
    currentTimeSec: number;
    durationSec: number;
    isPlaying: boolean;
  }) => void;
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

export const StagePlayer = forwardRef<StagePlayerHandle, StagePlayerProps>(function StagePlayer(
  {
    title,
    artist,
    thumbnailUrl,
    youtubeId,
    mode,
    isPlaying,
    hasAudioLoaded,
    currentTimeSec,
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
    onYoutubeClockTick,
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
  },
  ref
) {
  const stageRootRef = useRef<HTMLElement | null>(null);
  const ytHostRef = useRef<HTMLDivElement | null>(null);
  const ytPlayerRef = useRef<YTPlayerInstance | null>(null);
  const ytReadyRef = useRef(false);
  const loadedVideoIdRef = useRef<string | null>(null);
  const onClockTickRef = useRef(onYoutubeClockTick);
  const onEndedRef = useRef(onYoutubeEnded);
  const onFsChangeRef = useRef(onFullscreenChange);
  const stemAudioMasterRef = useRef(hasAudioLoaded && mode === 'stem_ai');
  const isPlayingPropRef = useRef(isPlaying);
  const currentTimeSecRef = useRef(currentTimeSec);
  const durationSecRef = useRef(durationSec);
  const masterVolumeRef = useRef(masterVolume);
  const prevNonZeroVolRef = useRef(90);
  const lastDriftSeekAtRef = useRef(0);
  const handoffGraceUntilRef = useRef(0);
  const ytFadeTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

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

  onClockTickRef.current = onYoutubeClockTick;
  onEndedRef.current = onYoutubeEnded;
  onFsChangeRef.current = onFullscreenChange;
  stemAudioMasterRef.current = hasAudioLoaded && mode === 'stem_ai';
  isPlayingPropRef.current = isPlaying;
  currentTimeSecRef.current = currentTimeSec;
  durationSecRef.current = durationSec;
  masterVolumeRef.current = masterVolume;
  if (masterVolume > 0) prevNonZeroVolRef.current = masterVolume;
  isFullscreenRef.current = isFullscreen;
  fsUpNextOpenRef.current = fsUpNextOpen;
  fsMixerOpenRef.current = fsMixerOpen;
  fsSearchOpenRef.current = fsSearchOpen;
  fsSyncPopoverOpenRef.current = fsSyncPopoverOpen;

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
        onSeek(Math.max(0, currentTimeSecRef.current - 5));
        wakeFsControls();
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        const maxDur = durationSecRef.current > 0 ? durationSecRef.current : 9999;
        onSeek(Math.min(maxDur, currentTimeSecRef.current + 5));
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
            lastDriftSeekAtRef.current = Date.now();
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
        if (durationMs <= 20 || startVol <= 0) {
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
          if (stemAudioMasterRef.current && !isPlayingPropRef.current) {
            ytPlayerRef.current.cueVideoById(youtubeId, 0);
          } else {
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

      ytPlayerRef.current = new window.YT.Player(mountDiv, {
        videoId: youtubeId,
        playerVars: {
          autoplay: 0,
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
                ev.target.seekTo(currentTimeSecRef.current, true);
                ev.target.playVideo();
              } else {
                ev.target.pauseVideo();
              }
            }
            const dur = ev.target.getDuration?.() ?? 0;
            if (dur > 0) {
              onClockTickRef.current?.({
                currentTimeSec: ev.target.getCurrentTime?.() ?? 0,
                durationSec: dur,
                isPlaying: ev.target.getPlayerState?.() === 1,
              });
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
              if (!isPlayingPropRef.current && ev.data === 1) {
                ytPlayerRef.current.pauseVideo();
                ytPlayerRef.current.seekTo(currentTimeSecRef.current, true);
              }
              return;
            }
            // Non-stem mode (before AI finishes or Karaoke Direct)
            if (ev.data === 0) {
              onEndedRef.current?.();
            }
            if (ytPlayerRef.current) {
              onClockTickRef.current?.({
                currentTimeSec: ytPlayerRef.current.getCurrentTime?.() ?? 0,
                durationSec: ytPlayerRef.current.getDuration?.() ?? 0,
                isPlaying: ev.data === 1,
              });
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
  }, [youtubeId]);

  // Re-sweep and suppress YouTube's built-in captions whenever playback starts or CC overlay toggles
  useEffect(() => {
    if (!ytReadyRef.current || !ytPlayerRef.current) return;
    disableYouTubeCaptions(ytPlayerRef.current);
  }, [showLyricsOverlay, isPlaying, youtubeId]);

  // Poll YouTube clock every 120ms when YouTube is driving playback (before 4 Stems finish or Karaoke Direct)
  useEffect(() => {
    if (!youtubeId || (hasAudioLoaded && mode === 'stem_ai')) return;

    const timer = setInterval(() => {
      const player = ytPlayerRef.current;
      if (!player || !ytReadyRef.current) return;
      try {
        const cur = player.getCurrentTime?.() ?? 0;
        const dur = player.getDuration?.() ?? 0;
        const st = player.getPlayerState?.();
        onClockTickRef.current?.({
          currentTimeSec: cur,
          durationSec: dur,
          isPlaying: st === 1,
        });
      } catch {
        // ignore transient iframe readiness errors
      }
    }, 120);

    return () => clearInterval(timer);
  }, [youtubeId, hasAudioLoaded, mode]);

  // Lock YouTube playback strictly to 4-stem Web Audio when loaded
  useEffect(() => {
    const player = ytPlayerRef.current;
    if (!player || !ytReadyRef.current || !youtubeId) return;

    if (hasAudioLoaded && mode === 'stem_ai') {
      const inHandoffGrace = Date.now() < handoffGraceUntilRef.current;
      if (!inHandoffGrace) {
        player.mute();
      }
      try {
        player.setPlaybackRate(tempoRate);
      } catch {
        // ignore unsupported rate
      }
      if (isPlaying) {
        player.playVideo();
        const ytTime = player.getCurrentTime?.() ?? 0;
        const driftLimit = inHandoffGrace ? 1.1 : 0.55;
        if (Math.abs(ytTime - currentTimeSecRef.current) > driftLimit) {
          lastDriftSeekAtRef.current = Date.now();
          player.seekTo(currentTimeSecRef.current, true);
        }
      } else {
        player.pauseVideo();
      }
    } else {
      player.unMute();
      try {
        player.setPlaybackRate(tempoRate);
      } catch {
        // ignore
      }
    }
  }, [youtubeId, hasAudioLoaded, mode, isPlaying, tempoRate]);

  // Gentle 1Hz video drift correction while 4-stem Web Audio is master clock
  useEffect(() => {
    if (!youtubeId || !hasAudioLoaded || mode !== 'stem_ai' || !isPlaying) return;

    const timer = setInterval(() => {
      const player = ytPlayerRef.current;
      if (!player || !ytReadyRef.current) return;
      if (Date.now() - lastDriftSeekAtRef.current < 1800) return;
      try {
        const st = player.getPlayerState?.();
        if (st !== 1 && st !== 3) {
          player.playVideo();
        }
        const ytTime = player.getCurrentTime?.() ?? 0;
        const target = currentTimeSecRef.current;
        if (Math.abs(ytTime - target) > 0.55) {
          lastDriftSeekAtRef.current = Date.now();
          player.seekTo(target, true);
        }
      } catch {
        // ignore transient iframe errors
      }
    }, 1000);

    return () => clearInterval(timer);
  }, [youtubeId, hasAudioLoaded, mode, isPlaying]);

  const activeLyric = findActiveLyric(lyrics, currentTimeSec, syncOffsetMs);
  const canControlPlayback = hasAudioLoaded || Boolean(youtubeId);
  const isMiniActive = miniMode && !isFullscreen;
  const shouldRenderLyrics = showLyricsOverlay && mode === 'stem_ai' && !isMiniActive;
  const maxLyricUnits = isFullscreen ? 38 : 30;
  const balancedWordRows =
    shouldRenderLyrics && activeLyric.line && activeLyric.line.words.length > 0
      ? splitBalancedWordRows(activeLyric.line.words, maxLyricUnits)
      : [];
  const balancedTextLines =
    shouldRenderLyrics && activeLyric.line && activeLyric.line.words.length === 0
      ? splitBalancedLyricLines(activeLyric.line.text, maxLyricUnits)
      : [];
  const activeLineIsThai = activeLyric.line ? hasThaiScript(activeLyric.line.text) : false;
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
                <span className="inline-flex items-center gap-1.5 rounded-full bg-black/75 px-3 py-1.5 text-xs font-bold text-white opacity-0 ring-1 ring-white/25 backdrop-blur-sm transition group-hover:opacity-100">
                  <Maximize2 className="h-3.5 w-3.5 text-[#ff7a2f]" />
                  กลับหน้าเวที
                </span>
              ) : (
                !isPlaying &&
                canControlPlayback && (
                  <span className="flex h-16 w-16 items-center justify-center rounded-full bg-black/65 text-white ring-1 ring-white/25 backdrop-blur-sm transition group-hover:scale-105 group-hover:bg-[#ff5a1f]">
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
                ? artist || 'กำลังใช้เสียง 4 แทร็กแบบ Real-time'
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
          <div className="pointer-events-none absolute left-1/2 top-4 z-20 -translate-x-1/2 rounded-full border border-white/15 bg-[#12141c]/90 px-4 py-1.5 text-xs font-medium text-slate-100 shadow-lg backdrop-blur-md">
            {statusBanner}
          </div>
        )}

        {/* Synced Karaoke Lyrics Overlay (Balanced Thai + English line wrapping & sequential wipe!) */}
        {shouldRenderLyrics && (
          <div
            className={`pointer-events-none absolute inset-x-0 z-20 flex flex-col items-center justify-end px-4 pb-1 text-center transition-all duration-300 ${lyricsBottomClass}`}
          >
            {mvIntroEndSec > 3 && currentTimeSec < mvIntroEndSec - 0.5 ? (
              <div className="pointer-events-auto flex flex-wrap items-center justify-center gap-2.5 rounded-xl border border-amber-400/35 bg-black/80 px-4 py-2 backdrop-blur-md">
                <span className="text-xs font-medium text-amber-200">
                  ช่วงเกริ่นนำ MV (เริ่มร้องที่ {formatClock(mvIntroEndSec)} • อีก{' '}
                  {Math.max(1, Math.ceil(mvIntroEndSec - currentTimeSec))} วิ)
                </span>
                {onSkipMvIntro && (
                  <button
                    type="button"
                    onClick={onSkipMvIntro}
                    className="rounded-lg bg-[#ff5a1f] px-3 py-1 text-xs font-bold text-white hover:bg-[#ff6d38]"
                  >
                    ข้ามเกริ่นนำ →
                  </button>
                )}
              </div>
            ) : activeLyric.line ? (
              <div className="max-w-[92%] space-y-1.5 rounded-xl bg-black/60 px-5 py-2.5 backdrop-blur-[2px]">
                <p
                  lang={activeLineIsThai ? 'th' : 'en'}
                  style={{ textWrap: 'balance' }}
                  className={`font-display font-bold leading-snug tracking-normal drop-shadow-[0_2px_8px_rgba(0,0,0,0.95)] ${
                    isFullscreen
                      ? 'text-[clamp(1.85rem,3.6vw,3.5rem)]'
                      : 'text-[clamp(1.2rem,2.3vw,2.05rem)]'
                  }`}
                >
                  {balancedWordRows.length > 0
                    ? balancedWordRows.map((row, rowIdx) => (
                        <span key={`row-${rowIdx}`} className="block">
                          {row.words.map(({ word, originalIndex }, tokenIdx) => {
                            const sung = originalIndex <= activeLyric.activeWordIndex;
                            const current = originalIndex === activeLyric.activeWordIndex;
                            const prevText =
                              tokenIdx > 0 ? row.words[tokenIdx - 1].word.text : '';
                            const addGap =
                              tokenIdx > 0 && shouldInsertSpaceBetween(prevText, word.text);
                            return (
                              <span
                                key={`${word.start}-${originalIndex}`}
                                className={`inline transition-colors duration-150 ${
                                  addGap ? 'ml-[0.26em]' : ''
                                } ${
                                  current
                                    ? 'text-[#ff8c3a]'
                                    : sung
                                      ? 'text-amber-200'
                                      : 'text-white/92'
                                }`}
                              >
                                {word.text}
                              </span>
                            );
                          })}
                        </span>
                      ))
                    : balancedTextLines.map((row, rowIdx) => {
                        const span = Math.max(0.001, row.endRatio - row.startRatio);
                        const pct = Math.max(
                          0,
                          Math.min(100, ((activeLyric.lineProgress - row.startRatio) / span) * 100)
                        );
                        return (
                          <span key={`line-${rowIdx}`} className="block">
                            <span
                              className="bg-clip-text text-transparent"
                              style={{
                                backgroundImage: `linear-gradient(90deg, #ff8c3a ${pct.toFixed(
                                  1
                                )}%, rgba(255,255,255,0.94) ${pct.toFixed(1)}%)`,
                              }}
                            >
                              {row.text}
                            </span>
                          </span>
                        );
                      })}
                </p>

                {activeLyric.nextLine && (
                  <p
                    lang={hasThaiScript(activeLyric.nextLine.text) ? 'th' : 'en'}
                    style={{ textWrap: 'balance' }}
                    className={`font-medium text-slate-200/90 drop-shadow ${
                      isFullscreen ? 'text-lg sm:text-2xl' : 'text-xs sm:text-base'
                    }`}
                  >
                    {activeLyric.nextLine.text}
                  </p>
                )}
              </div>
            ) : activeLyric.nextLine ? (
              <div className="max-w-3xl rounded-xl border border-white/12 bg-black/70 px-5 py-2.5 backdrop-blur-sm">
                {activeLyric.nextLineStartsInSec !== null &&
                activeLyric.nextLineStartsInSec <= 4.0 ? (
                  <div className="mb-1 flex items-center justify-center gap-2">
                    <span className="text-xs font-bold text-[#ff8c3a]">เตรียมร้อง...</span>
                    <span className="inline-flex items-center gap-1.5 font-mono-tech text-xs font-bold text-amber-200">
                      {[3, 2, 1].map((dot) => {
                        const rem = Math.ceil(activeLyric.nextLineStartsInSec ?? 0);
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
                ) : activeLyric.isInstrumentalBreak ? (
                  <p className="text-xs font-medium text-cyan-300">
                    ท่อนดนตรี — รอเข้าท่อนถัดไป
                    {activeLyric.nextLineStartsInSec !== null
                      ? ` (อีก ${Math.max(1, Math.ceil(activeLyric.nextLineStartsInSec))} วิ)`
                      : ''}
                  </p>
                ) : (
                  <p className="text-xs text-amber-300">
                    เตรียมร้อง
                    {activeLyric.nextLineStartsInSec !== null &&
                    activeLyric.nextLineStartsInSec > 1
                      ? ` (อีก ${Math.ceil(activeLyric.nextLineStartsInSec)} วิ)`
                      : '...'}
                  </p>
                )}
                <p
                  className={`mt-0.5 font-semibold ${
                    activeLyric.nextLineStartsInSec !== null &&
                    activeLyric.nextLineStartsInSec <= 4.0
                      ? 'text-white'
                      : 'text-slate-200/90'
                  } ${isFullscreen ? 'text-2xl sm:text-3xl' : 'text-base sm:text-lg'}`}
                >
                  {activeLyric.nextLine.text}
                </p>
              </div>
            ) : null}
          </div>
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
          currentTimeSec={currentTimeSec}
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
});
