'use client';

import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type CSSProperties,
} from 'react';
import {
  Cloud,
  FastForward,
  Loader2,
  Maximize2,
  Minimize2,
  Music2,
  Pause,
  Play,
  Sparkles,
  Tv,
} from 'lucide-react';
import { findActiveLyric } from '@/lib/lrc-parser';
import type { LyricsAlignmentMode, QueueMode, SyncedLine } from '@/lib/types';

export interface StagePlayerHandle {
  ytPlay: () => void;
  ytPause: () => void;
  ytSeek: (sec: number) => void;
  ytGetCurrentTime: () => number;
  ytSetVolume: (vol: number) => void;
}

interface StagePlayerProps {
  title: string;
  artist: string;
  youtubeId: string | null;
  mode: QueueMode;
  isPlaying: boolean;
  hasAudioLoaded: boolean;
  currentTimeSec: number;
  durationSec: number;
  tempoRate: number;
  lyrics: SyncedLine[];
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
  onAdjustSyncOffset: (deltaMs: number) => void;
  onResetSyncOffset: () => void;
  onSyncFirstLineHere?: () => void;
  onAiRealignLyrics?: () => void;
  onSkipMvIntro?: () => void;
  onYoutubeClockTick?: (tick: {
    currentTimeSec: number;
    durationSec: number;
    isPlaying: boolean;
  }) => void;
  onYoutubeEnded?: () => void;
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
  destroy: () => void;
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
    youtubeId,
    mode,
    isPlaying,
    hasAudioLoaded,
    currentTimeSec,
    durationSec,
    tempoRate,
    lyrics,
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
    onAdjustSyncOffset,
    onResetSyncOffset,
    onSyncFirstLineHere,
    onAiRealignLyrics,
    onSkipMvIntro,
    onYoutubeClockTick,
    onYoutubeEnded,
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
  const stemAudioMasterRef = useRef(hasAudioLoaded && mode === 'stem_ai');
  const currentTimeSecRef = useRef(currentTimeSec);
  const lastDriftSeekAtRef = useRef(0);

  const [isFullscreen, setIsFullscreen] = useState(false);

  onClockTickRef.current = onYoutubeClockTick;
  onEndedRef.current = onYoutubeEnded;
  stemAudioMasterRef.current = hasAudioLoaded && mode === 'stem_ai';
  currentTimeSecRef.current = currentTimeSec;

  useImperativeHandle(ref, () => ({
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
  }));

  // Track Fullscreen state (keeps Karaoke Lyrics overlaid ON TOP of the fullscreen MV!)
  useEffect(() => {
    const onFsChange = () => {
      const fsEl =
        document.fullscreenElement ||
        (document as Document & { webkitFullscreenElement?: Element | null })
          .webkitFullscreenElement;
      setIsFullscreen(Boolean(fsEl));
    };
    document.addEventListener('fullscreenchange', onFsChange);
    document.addEventListener('webkitfullscreenchange', onFsChange);
    return () => {
      document.removeEventListener('fullscreenchange', onFsChange);
      document.removeEventListener('webkitfullscreenchange', onFsChange);
    };
  }, []);

  const toggleFullscreen = async () => {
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
  };

  // Mount & switch YouTube IFrame imperatively inside ytHostRef (React never breaks the iframe node!)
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
          ytPlayerRef.current.loadVideoById(youtubeId, 0);
        }
        return;
      }

      // Clean imperative child node for YT.Player so React doesn't conflict with iframe replacement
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
          autoplay: 1,
          controls: 1,
          fs: 0, // Use our custom Fullscreen button so synced karaoke lyrics stay visible in fullscreen!
          rel: 0,
          modestbranding: 1,
          playsinline: 1,
        },
        events: {
          onReady: (ev) => {
            ytReadyRef.current = true;
            applyAudioRouting(ev.target);
            const dur = ev.target.getDuration?.() ?? 0;
            if (dur > 0) {
              onClockTickRef.current?.({
                currentTimeSec: ev.target.getCurrentTime?.() ?? 0,
                durationSec: dur,
                isPlaying: ev.target.getPlayerState?.() === 1,
              });
            }
          },
          onStateChange: (ev) => {
            // 0 = ENDED, 1 = PLAYING, 2 = PAUSED
            if (ev.data === 0 && !stemAudioMasterRef.current) {
              onEndedRef.current?.();
            }
            if (!stemAudioMasterRef.current && ytPlayerRef.current) {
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

  // Poll YouTube clock every 100ms when YouTube is driving playback (before 4 Stems finish or in Karaoke Direct)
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
    }, 100);

    return () => clearInterval(timer);
  }, [youtubeId, hasAudioLoaded, mode]);

  // When 4 Stems ARE loaded in Web Audio: mute YouTube & control play/pause/rate (without 60fps re-triggers!)
  useEffect(() => {
    const player = ytPlayerRef.current;
    if (!player || !ytReadyRef.current || !youtubeId) return;

    if (hasAudioLoaded && mode === 'stem_ai') {
      player.mute();
      try {
        player.setPlaybackRate(tempoRate);
      } catch {
        // ignore unsupported rate
      }
      if (isPlaying) {
        player.playVideo();
        const ytTime = player.getCurrentTime?.() ?? 0;
        if (Math.abs(ytTime - currentTimeSecRef.current) > 0.6) {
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
      if (Date.now() - lastDriftSeekAtRef.current < 2000) return;
      try {
        const ytTime = player.getCurrentTime?.() ?? 0;
        const target = currentTimeSecRef.current;
        if (Math.abs(ytTime - target) > 0.6) {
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

  const seekStyle = {
    '--control-value': String(currentTimeSec),
    '--attr-min': '0',
    '--attr-max': String(Math.max(1, durationSec)),
    '--slider-fill-color': '#ff5a1f',
  } as CSSProperties;

  return (
    <section
      ref={stageRootRef}
      aria-label="Karaoke Stage Viewport"
      className={`overflow-hidden bg-[#0e121b] shadow-2xl ${
        isFullscreen
          ? 'flex h-screen w-screen flex-col rounded-none border-0'
          : 'rounded-2xl border border-white/10'
      }`}
    >
      {/* MV + Synced Karaoke Lyrics Canvas (100% BRIGHT — NO full-screen dark scrim!) */}
      <div
        className={`relative w-full overflow-hidden bg-black ${
          isFullscreen
            ? 'min-h-0 flex-1'
            : 'aspect-[16/9] max-h-[470px]'
        }`}
      >
        {/* YouTube MV Background */}
        {youtubeId ? (
          <div className="absolute inset-0">
            <div ref={ytHostRef} className="h-full w-full" />
            {/* Subtle bottom-only legibility strip strictly behind karaoke lyrics (top 80% of video stays 100% bright!) */}
            {mode === 'stem_ai' && lyrics.length > 0 && (
              <div className="pointer-events-none absolute inset-x-0 bottom-0 h-32 bg-gradient-to-t from-black/80 via-black/30 to-transparent" />
            )}
          </div>
        ) : (
          <div className="absolute inset-0 flex flex-col items-center justify-center bg-gradient-to-br from-[#141928] via-[#0d111a] to-[#1a1219] p-6 text-center">
            <div className="mb-3 flex h-16 w-16 items-center justify-center rounded-2xl bg-[#ff5a1f]/15 text-[#ff7a2f] ring-1 ring-[#ff5a1f]/35">
              <Music2 className="h-8 w-8" />
            </div>
            <p className="font-display text-lg font-bold text-white">
              {hasAudioLoaded ? title : 'พร้อมเริ่มเวทีคาราโอเกะ BandBox'}
            </p>
            <p className="mt-1 max-w-md text-xs text-slate-400">
              {hasAudioLoaded
                ? artist || 'กำลังใช้เสียง 4 แทร็กแบบ Real-time'
                : 'กดปุ่ม "+ เพิ่มเพลงเข้าคิว" ด้านบนแผงคิวทางขวา หรือให้เพื่อนสแกน QR เพื่อเริ่มร้องได้เลย'}
            </p>
          </div>
        )}

        {/* Top Stage HUD Badges + Fullscreen Button */}
        <div className="pointer-events-none absolute inset-x-0 top-0 flex items-center justify-between gap-2 p-3">
          <div className="flex items-center gap-2 rounded-full bg-black/60 px-3 py-1.5 backdrop-blur-md">
            <Tv className="h-3.5 w-3.5 text-[#ff7a2f]" />
            <span className="max-w-[220px] truncate text-xs font-semibold text-white sm:max-w-md">
              {title || 'ยังไม่ได้เลือกเพลง'}
            </span>
            {artist && <span className="hidden text-xs text-slate-300 sm:inline">• {artist}</span>}
          </div>

          <div className="pointer-events-auto flex items-center gap-2">
            <span
              className={`rounded-full px-3 py-1 font-mono-tech text-[11px] font-bold backdrop-blur-md ${
                mode === 'karaoke_direct'
                  ? 'bg-emerald-500/25 text-emerald-200 ring-1 ring-emerald-400/40'
                  : hasAudioLoaded
                    ? 'bg-[#ff5a1f]/30 text-amber-200 ring-1 ring-[#ff5a1f]/50'
                    : 'bg-cyan-500/25 text-cyan-200 ring-1 ring-cyan-400/40'
              }`}
            >
              {mode === 'karaoke_direct'
                ? 'KARAOKE DIRECT'
                : hasAudioLoaded
                  ? 'STEM AI 4-CH + LYRICS'
                  : 'YOUTUBE MV + LYRICS'}
            </span>

            <button
              type="button"
              onClick={() => void toggleFullscreen()}
              className="inline-flex items-center gap-1 rounded-full bg-black/65 px-2.5 py-1.5 text-xs font-semibold text-white backdrop-blur-md transition hover:bg-black/85"
              title={isFullscreen ? 'ออกจากเต็มจอ' : 'ขยายวิดีโอเต็มจอพร้อมเนื้อเพลง'}
            >
              {isFullscreen ? (
                <Minimize2 className="h-3.5 w-3.5" />
              ) : (
                <Maximize2 className="h-3.5 w-3.5" />
              )}
              <span className="hidden sm:inline">{isFullscreen ? 'ย่อจอ' : 'เต็มจอ'}</span>
            </button>
          </div>
        </div>

        {/* Status Toast */}
        {statusBanner && (
          <div className="pointer-events-none absolute left-1/2 top-14 -translate-x-1/2 rounded-full border border-cyan-400/30 bg-slate-950/85 px-4 py-1 text-xs text-cyan-200 shadow-lg backdrop-blur-md">
            {statusBanner}
          </div>
        )}

        {/* Karaoke Synced Lyrics Overlay / MV Story Prologue Skip Pill */}
        {mode === 'stem_ai' && (
          <div className="pointer-events-none absolute inset-x-0 bottom-2 flex flex-col items-center justify-end px-4 pb-2 text-center">
            {mvIntroEndSec > 3 && currentTimeSec < mvIntroEndSec - 0.5 ? (
              <div className="pointer-events-auto flex flex-wrap items-center justify-center gap-2.5 rounded-2xl border border-amber-400/35 bg-black/75 px-4 py-2.5 backdrop-blur-md shadow-xl">
                <span className="text-xs font-medium text-amber-200">
                  ช่วงเกริ่นนำ MV (เพลงเริ่มที่ {formatClock(mvIntroEndSec)} • อีก{' '}
                  {Math.max(1, Math.ceil(mvIntroEndSec - currentTimeSec))} วิ)
                </span>
                {onSkipMvIntro && (
                  <button
                    type="button"
                    onClick={onSkipMvIntro}
                    className="rounded-xl bg-[#ff5a1f] px-3 py-1.5 text-xs font-bold text-white shadow hover:bg-[#ff6d38]"
                  >
                    ข้ามช่วงเกริ่นนำ →
                  </button>
                )}
              </div>
            ) : activeLyric.line ? (
              <div className="max-w-4xl space-y-1.5 rounded-2xl bg-black/45 px-5 py-2.5 backdrop-blur-[2px]">
                <p
                  className={`font-display font-bold leading-snug tracking-wide drop-shadow-[0_3px_10px_rgba(0,0,0,0.98)] ${
                    isFullscreen
                      ? 'text-3xl sm:text-5xl md:text-6xl'
                      : 'text-xl sm:text-3xl md:text-4xl'
                  }`}
                >
                  {activeLyric.line.words.length > 0 ? (
                    activeLyric.line.words.map((w, idx) => {
                      const sung = idx <= activeLyric.activeWordIndex;
                      const current = idx === activeLyric.activeWordIndex;
                      return (
                        <span
                          key={`${w.start}-${idx}`}
                          className={`mx-1 inline-block transition-all duration-150 ${
                            current
                              ? 'scale-105 text-[#ff8c3a] drop-shadow-[0_0_16px_rgba(255,90,31,0.85)]'
                              : sung
                                ? 'text-amber-200'
                                : 'text-white/85'
                          }`}
                        >
                          {w.text}
                        </span>
                      );
                    })
                  ) : (
                    <span
                      className="bg-clip-text text-transparent"
                      style={{
                        backgroundImage: `linear-gradient(90deg, #ff8c3a ${Math.round(
                          activeLyric.lineProgress * 100
                        )}%, rgba(255,255,255,0.92) ${Math.round(activeLyric.lineProgress * 100)}%)`,
                      }}
                    >
                      {activeLyric.line.text}
                    </span>
                  )}
                </p>

                {activeLyric.nextLine && (
                  <p
                    className={`font-medium text-slate-200/90 drop-shadow ${
                      isFullscreen ? 'text-lg sm:text-2xl' : 'text-xs sm:text-base'
                    }`}
                  >
                    {activeLyric.nextLine.text}
                  </p>
                )}
              </div>
            ) : activeLyric.nextLine ? (
              <div className="max-w-3xl rounded-2xl border border-white/15 bg-black/65 px-5 py-2.5 backdrop-blur-sm shadow-xl">
                {activeLyric.nextLineStartsInSec !== null &&
                activeLyric.nextLineStartsInSec <= 4.0 ? (
                  <div className="mb-1 flex items-center justify-center gap-2">
                    <span className="text-[11px] font-bold uppercase tracking-widest text-[#ff8c3a]">
                      เตรียมร้อง...
                    </span>
                    <span className="inline-flex items-center gap-1.5 font-mono-tech text-xs font-extrabold text-amber-200">
                      {[3, 2, 1].map((dot) => {
                        const rem = Math.ceil(activeLyric.nextLineStartsInSec ?? 0);
                        const lit = rem <= dot && rem >= 1;
                        return (
                          <span
                            key={dot}
                            className={`flex h-5 w-5 items-center justify-center rounded-full text-[11px] transition ${
                              lit
                                ? 'bg-[#ff5a1f] text-white shadow-[0_0_10px_rgba(255,90,31,0.9)]'
                                : 'bg-white/15 text-slate-400'
                            }`}
                          >
                            {dot}
                          </span>
                        );
                      })}
                    </span>
                  </div>
                ) : activeLyric.isInstrumentalBreak ? (
                  <p className="text-[11px] font-semibold tracking-wide text-cyan-300">
                    ♪ ท่อนดนตรี — รอเข้าท่อนถัดไป
                    {activeLyric.nextLineStartsInSec !== null
                      ? ` (อีก ${Math.max(1, Math.ceil(activeLyric.nextLineStartsInSec))} วิ)`
                      : ''}
                  </p>
                ) : (
                  <p className="text-[11px] uppercase tracking-widest text-amber-300">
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
                  } ${
                    isFullscreen ? 'text-2xl sm:text-3xl' : 'text-base sm:text-lg'
                  }`}
                >
                  {activeLyric.nextLine.text}
                </p>
              </div>
            ) : null}
          </div>
        )}
      </div>

      {/* Transport, Fullscreen & Sync Offset Control Strip */}
      <div className="shrink-0 border-t border-white/10 bg-[#131722] p-3.5">
        {/* Seek Bar */}
        <div className="mb-2 flex items-center gap-3">
          <span className="w-11 font-mono-tech text-xs text-slate-300 tabular-nums">
            {formatClock(currentTimeSec)}
          </span>
          <label className="sr-only" htmlFor="stage-seek-slider">
            Seek playback position
          </label>
          <input
            id="stage-seek-slider"
            type="range"
            min={0}
            max={Math.max(1, durationSec)}
            step={0.1}
            value={Math.min(currentTimeSec, Math.max(1, durationSec))}
            disabled={!canControlPlayback || durationSec <= 0}
            onChange={(e) => onSeek(Number(e.target.value))}
            className="studio-slider"
            style={seekStyle}
          />
          <span className="w-11 text-right font-mono-tech text-xs text-slate-400 tabular-nums">
            {formatClock(durationSec)}
          </span>
        </div>

        {/* Transport Buttons */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={onPlayPause}
              disabled={!canControlPlayback}
              className="inline-flex items-center gap-2 rounded-xl bg-[#ff5a1f] px-4 py-2 text-sm font-bold text-white shadow-lg shadow-[#ff5a1f]/30 transition hover:bg-[#ff6d38] disabled:opacity-40"
            >
              {isPlaying ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4" />}
              {isPlaying ? 'หยุดชั่วคราว' : 'เล่นเพลง'}
            </button>

            <button
              type="button"
              onClick={onSkipNext}
              className="inline-flex items-center gap-1.5 rounded-xl border border-white/10 bg-white/5 px-3 py-2 text-xs font-semibold text-slate-200 transition hover:bg-white/10"
            >
              <FastForward className="h-4 w-4" />
              ข้ามไปเพลงถัดไป
            </button>

            <button
              type="button"
              onClick={() => void toggleFullscreen()}
              className="inline-flex items-center gap-1.5 rounded-xl border border-white/10 bg-white/5 px-3 py-2 text-xs font-semibold text-slate-200 transition hover:bg-white/10"
            >
              {isFullscreen ? (
                <Minimize2 className="h-4 w-4" />
              ) : (
                <Maximize2 className="h-4 w-4" />
              )}
              {isFullscreen ? 'ออกจากเต็มจอ' : 'เต็มจอ'}
            </button>
          </div>

          {/* Live Lyrics Sync Offset Controls (Coarse ±5s / ±1s, Fine ±0.1s, & 1-Tap Sync!) */}
          <div className="flex flex-wrap items-center gap-1 rounded-xl border border-white/10 bg-black/30 px-2 py-1.5">
            <span className="mr-0.5 text-[11px] text-slate-400">ซิงค์เนื้อ:</span>
            <button
              type="button"
              onClick={() => onAdjustSyncOffset(-5000)}
              className="rounded bg-white/8 px-1.5 py-0.5 font-mono-tech text-[11px] hover:bg-white/15"
              title="ช้าลง 5 วินาที"
            >
              -5s
            </button>
            <button
              type="button"
              onClick={() => onAdjustSyncOffset(-1000)}
              className="rounded bg-white/8 px-1.5 py-0.5 font-mono-tech text-[11px] hover:bg-white/15"
              title="ช้าลง 1 วินาที"
            >
              -1s
            </button>
            <button
              type="button"
              onClick={() => onAdjustSyncOffset(-100)}
              className="rounded bg-white/8 px-1.5 py-0.5 font-mono-tech text-[11px] hover:bg-white/15"
            >
              -0.1s
            </button>
            <button
              type="button"
              onClick={onResetSyncOffset}
              className="min-w-[54px] text-center font-mono-tech text-xs font-semibold text-amber-300"
              title="คลิกเพื่อรีเซ็ต Offset เป็น 0"
            >
              {syncOffsetMs >= 0
                ? `+${(syncOffsetMs / 1000).toFixed(1)}s`
                : `${(syncOffsetMs / 1000).toFixed(1)}s`}
            </button>
            <button
              type="button"
              onClick={() => onAdjustSyncOffset(100)}
              className="rounded bg-white/8 px-1.5 py-0.5 font-mono-tech text-[11px] hover:bg-white/15"
            >
              +0.1s
            </button>
            <button
              type="button"
              onClick={() => onAdjustSyncOffset(1000)}
              className="rounded bg-white/8 px-1.5 py-0.5 font-mono-tech text-[11px] hover:bg-white/15"
              title="เร็วขึ้น 1 วินาที"
            >
              +1s
            </button>
            <button
              type="button"
              onClick={() => onAdjustSyncOffset(5000)}
              className="rounded bg-white/8 px-1.5 py-0.5 font-mono-tech text-[11px] hover:bg-white/15"
              title="เร็วขึ้น 5 วินาที"
            >
              +5s
            </button>
            {lyrics.length > 0 && onSyncFirstLineHere && (
              <button
                type="button"
                onClick={onSyncFirstLineHere}
                className="ml-1 rounded-lg bg-amber-500/20 px-2.5 py-0.5 text-xs font-bold text-amber-200 ring-1 ring-amber-400/40 hover:bg-amber-500/30"
                title="กดปุ่มนี้ทันทีเมื่อนักร้องเริ่มร้องประโยคแรกของเพลง (ซิงค์ให้ตรงเป๊ะและจำไว้บนคลาวด์ให้เพลงนี้!)"
              >
                ท่อนแรกเริ่มตรงนี้
              </button>
            )}
            {onAiRealignLyrics && (
              <button
                type="button"
                disabled={!canRealignLyrics || isRealigningLyrics}
                onClick={onAiRealignLyrics}
                className="ml-1 inline-flex items-center gap-1 rounded-lg bg-cyan-500/20 px-2.5 py-0.5 text-xs font-bold text-cyan-200 ring-1 ring-cyan-400/40 transition hover:bg-cyan-500/30 disabled:opacity-40"
                title="ใช้ AI Whisper จับคลื่นเสียงร้องใหม่แบบท่อนต่อท่อน เหมาะกับคลิปคอนเสิร์ต/แสดงสดที่มีช่วงศิลปินพูดคุยกับแฟนๆ (บันทึกซับขึ้น Drive 5TB + จำค่าไว้บน Supabase)"
              >
                {isRealigningLyrics ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Sparkles className="h-3.5 w-3.5" />
                )}
                {isRealigningLyrics ? 'AI กำลังจับซับ...' : 'AI จับซับคอนเสิร์ต'}
              </button>
            )}
            {lyricsMode === 'concert' && (
              <span
                className="ml-1 rounded-md bg-emerald-500/20 px-2 py-0.5 text-xs font-semibold text-emerald-200"
                title="ซับเพลงนี้ผ่านการซิงค์ด้วย AI โหมดคอนเสิร์ตและบันทึกไว้บน Drive 5TB แล้ว"
              >
                AI คอนเสิร์ต ✓
              </span>
            )}
            {syncSavedToCloud && (
              <span className="ml-1 inline-flex items-center gap-1 text-xs font-semibold text-emerald-300">
                <Cloud className="h-3.5 w-3.5" />
                จำค่าแล้ว
              </span>
            )}
          </div>
        </div>
      </div>
    </section>
  );
});
