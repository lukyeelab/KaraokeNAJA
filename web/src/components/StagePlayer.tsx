'use client';

import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from 'react';
import { Music2, Play } from 'lucide-react';
import { findActiveLyric } from '@/lib/lrc-parser';
import type { LyricsAlignmentMode, QueueMode, SyncedLine } from '@/lib/types';
import { PlayerControlBar } from './PlayerControlBar';

export interface StagePlayerHandle {
  ytPlay: () => void;
  ytPause: () => void;
  ytSeek: (sec: number) => void;
  ytGetCurrentTime: () => number;
  ytSetVolume: (vol: number) => void;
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
  const lastDriftSeekAtRef = useRef(0);

  const [isFullscreen, setIsFullscreen] = useState(false);

  onClockTickRef.current = onYoutubeClockTick;
  onEndedRef.current = onYoutubeEnded;
  onFsChangeRef.current = onFullscreenChange;
  stemAudioMasterRef.current = hasAudioLoaded && mode === 'stem_ai';
  isPlayingPropRef.current = isPlaying;
  currentTimeSecRef.current = currentTimeSec;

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
          onStateChange: (ev) => {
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
      player.mute();
      try {
        player.setPlaybackRate(tempoRate);
      } catch {
        // ignore unsupported rate
      }
      if (isPlaying) {
        player.playVideo();
        const ytTime = player.getCurrentTime?.() ?? 0;
        if (Math.abs(ytTime - currentTimeSecRef.current) > 0.5) {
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
  const shouldRenderLyrics = showLyricsOverlay && mode === 'stem_ai';

  return (
    <section
      ref={stageRootRef}
      aria-label="Karaoke Stage Viewport"
      className={`overflow-hidden bg-black ${
        isFullscreen
          ? 'flex h-screen w-screen flex-col rounded-none border-0'
          : 'rounded-2xl border border-white/10'
      }`}
    >
      {/* Pure, Unobstructed 16:9 MV Canvas (ZERO colliding top badges or double seek bars!) */}
      <div
        className={`relative w-full overflow-hidden bg-black ${
          isFullscreen ? 'min-h-0 flex-1' : 'aspect-video max-h-[520px]'
        }`}
      >
        {youtubeId ? (
          <div className="absolute inset-0">
            <div ref={ytHostRef} className="pointer-events-none h-full w-full" />

            {/* Unified Click-to-Play / Double-Click-to-Fullscreen Surface (100% synced with bottom bar!) */}
            <button
              type="button"
              onClick={onPlayPause}
              onDoubleClick={() => void toggleFullscreen()}
              disabled={!canControlPlayback}
              aria-label={isPlaying ? 'หยุดวิดีโอชั่วคราว' : 'เล่นวิดีโอ'}
              className="group absolute inset-0 z-10 flex cursor-pointer items-center justify-center bg-transparent focus-visible:outline-2 focus-visible:outline-offset-[-4px] focus-visible:outline-[#ff5a1f]"
            >
              {!isPlaying && canControlPlayback && (
                <span className="flex h-16 w-16 items-center justify-center rounded-full bg-black/65 text-white ring-1 ring-white/25 backdrop-blur-sm transition group-hover:scale-105 group-hover:bg-[#ff5a1f]">
                  <Play className="ml-1 h-8 w-8 fill-current" />
                </span>
              )}
            </button>

            {/* Bottom legibility strip ONLY when our CC karaoke overlay is enabled and has lyrics */}
            {shouldRenderLyrics && lyrics.length > 0 && (
              <div className="pointer-events-none absolute inset-x-0 bottom-0 z-10 h-32 bg-gradient-to-t from-black/80 via-black/30 to-transparent" />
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
          </div>
        )}

        {/* Transient Status Toast (only appears briefly on actions) */}
        {statusBanner && (
          <div className="pointer-events-none absolute left-1/2 top-4 z-20 -translate-x-1/2 rounded-full border border-white/15 bg-[#12141c]/90 px-4 py-1.5 text-xs font-medium text-slate-100 shadow-lg backdrop-blur-md">
            {statusBanner}
          </div>
        )}

        {/* Synced Karaoke Lyrics Overlay (Controlled 1-to-1 by the CC button!) */}
        {shouldRenderLyrics && (
          <div className="pointer-events-none absolute inset-x-0 bottom-3 z-20 flex flex-col items-center justify-end px-4 pb-1 text-center">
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
              <div className="max-w-4xl space-y-1.5 rounded-xl bg-black/55 px-5 py-2.5 backdrop-blur-[2px]">
                <p
                  className={`font-display font-bold leading-snug tracking-wide drop-shadow-[0_2px_8px_rgba(0,0,0,0.95)] ${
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
                          className={`mx-1 inline-block transition-colors duration-150 ${
                            current
                              ? 'text-[#ff8c3a]'
                              : sung
                                ? 'text-amber-200'
                                : 'text-white/90'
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
                        )}%, rgba(255,255,255,0.94) ${Math.round(activeLyric.lineProgress * 100)}%)`,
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

      {/* Unified Control Bar inside Fullscreen Mode */}
      {isFullscreen && (
        <PlayerControlBar
          embeddedInFullscreen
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
