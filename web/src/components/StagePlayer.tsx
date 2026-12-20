'use client';

import { useEffect, useRef, type CSSProperties } from 'react';
import {
  FastForward,
  Music2,
  Pause,
  Play,
  Sparkles,
  Tv,
  Upload,
} from 'lucide-react';
import { findActiveLyric } from '@/lib/lrc-parser';
import type { QueueMode, SyncedLine } from '@/lib/types';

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
  statusBanner?: string | null;
  onPlayPause: () => void;
  onSeek: (sec: number) => void;
  onSkipNext: () => void;
  onAdjustSyncOffset: (deltaMs: number) => void;
  onResetSyncOffset: () => void;
  onLoadDemo: () => void;
  onUploadLocalFile: (file: File) => void;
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
  loadVideoById: (id: string) => void;
  cueVideoById: (id: string) => void;
  playVideo: () => void;
  pauseVideo: () => void;
  seekTo: (sec: number, allowSeekAhead?: boolean) => void;
  getCurrentTime: () => number;
  mute: () => void;
  unMute: () => void;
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

export function StagePlayer({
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
  statusBanner,
  onPlayPause,
  onSeek,
  onSkipNext,
  onAdjustSyncOffset,
  onResetSyncOffset,
  onLoadDemo,
  onUploadLocalFile,
}: StagePlayerProps) {
  const ytContainerRef = useRef<HTMLDivElement | null>(null);
  const ytPlayerRef = useRef<YTPlayerInstance | null>(null);
  const ytReadyRef = useRef(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Initialize YouTube IFrame Player when a YouTube videoId is active
  useEffect(() => {
    if (!youtubeId || typeof window === 'undefined') {
      if (ytPlayerRef.current) {
        try {
          ytPlayerRef.current.destroy();
        } catch {
          // ignore
        }
        ytPlayerRef.current = null;
        ytReadyRef.current = false;
      }
      return;
    }

    const mountPlayer = () => {
      if (!ytContainerRef.current || !window.YT?.Player) return;
      if (ytPlayerRef.current && ytReadyRef.current) {
        ytPlayerRef.current.cueVideoById(youtubeId);
        if (mode === 'stem_ai') ytPlayerRef.current.mute();
        else ytPlayerRef.current.unMute();
        return;
      }

      ytPlayerRef.current = new window.YT.Player(ytContainerRef.current, {
        videoId: youtubeId,
        playerVars: {
          autoplay: 0,
          controls: mode === 'karaoke_direct' ? 1 : 0,
          rel: 0,
          modestbranding: 1,
          playsinline: 1,
        },
        events: {
          onReady: (ev) => {
            ytReadyRef.current = true;
            if (mode === 'stem_ai') ev.target.mute();
            else ev.target.unMute();
          },
        },
      });
    };

    if (window.YT?.Player) {
      mountPlayer();
      return;
    }

    const existingScript = document.querySelector('script[src="https://www.youtube.com/iframe_api"]');
    if (!existingScript) {
      const tag = document.createElement('script');
      tag.src = 'https://www.youtube.com/iframe_api';
      document.head.appendChild(tag);
    }
    window.onYouTubeIframeAPIReady = mountPlayer;
  }, [youtubeId, mode]);

  // Keep muted YouTube MV video lockstep-synced with 4-stem Web Audio clock
  useEffect(() => {
    const player = ytPlayerRef.current;
    if (!player || !ytReadyRef.current || !youtubeId) return;

    if (mode === 'stem_ai') {
      player.mute();
      try {
        player.setPlaybackRate(tempoRate);
      } catch {
        // ignore unsupported rate
      }
      if (isPlaying) {
        player.playVideo();
        const ytTime = player.getCurrentTime?.() ?? 0;
        if (Math.abs(ytTime - currentTimeSec) > 0.45) {
          player.seekTo(currentTimeSec, true);
        }
      } else {
        player.pauseVideo();
      }
    } else {
      player.unMute();
    }
  }, [youtubeId, mode, isPlaying, currentTimeSec, tempoRate]);

  const activeLyric = findActiveLyric(lyrics, currentTimeSec, syncOffsetMs);

  const seekStyle = {
    '--control-value': String(currentTimeSec),
    '--attr-min': '0',
    '--attr-max': String(Math.max(1, durationSec)),
    '--slider-fill-color': '#ff5a1f',
  } as CSSProperties;

  return (
    <section
      aria-label="Karaoke Stage Viewport"
      className="overflow-hidden rounded-2xl border border-white/10 bg-[#0e121b] shadow-2xl"
    >
      {/* MV + Synced Karaoke Lyrics Canvas */}
      <div className="relative aspect-[16/9] max-h-[430px] w-full overflow-hidden bg-gradient-to-br from-[#141928] via-[#0d111a] to-[#1a1219]">
        {/* YouTube MV Background */}
        {youtubeId ? (
          <div className="absolute inset-0">
            <div ref={ytContainerRef} className="h-full w-full" />
            {mode === 'stem_ai' && (
              <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/90 via-black/35 to-black/45" />
            )}
          </div>
        ) : (
          <div className="absolute inset-0 flex flex-col items-center justify-center p-6 text-center">
            <div className="mb-3 flex h-16 w-16 items-center justify-center rounded-2xl bg-[#ff5a1f]/15 text-[#ff7a2f] ring-1 ring-[#ff5a1f]/35">
              <Music2 className="h-8 w-8" />
            </div>
            <p className="font-display text-lg font-bold text-white">
              {hasAudioLoaded ? title : 'พร้อมเริ่มเวทีคาราโอเกะ BandBox'}
            </p>
            <p className="mt-1 max-w-md text-xs text-slate-400">
              {hasAudioLoaded
                ? artist || 'กำลังใช้เสียง 4 แทร็กแบบ Real-time'
                : 'กดปุ่ม "ทดสอบเพลง 4 Stems ทันที" ด้านล่าง หรือเพิ่มลิงก์ YouTube / อัปโหลดไฟล์เสียงเข้าคิวได้เลย'}
            </p>
          </div>
        )}

        {/* Top Stage HUD Badges */}
        <div className="pointer-events-none absolute inset-x-0 top-0 flex items-center justify-between gap-2 p-3.5">
          <div className="flex items-center gap-2 rounded-full bg-black/65 px-3 py-1.5 backdrop-blur-md">
            <Tv className="h-3.5 w-3.5 text-[#ff7a2f]" />
            <span className="max-w-[240px] truncate text-xs font-semibold text-white sm:max-w-md">
              {title || 'ยังไม่ได้เลือกเพลง'}
            </span>
            {artist && <span className="hidden text-xs text-slate-400 sm:inline">• {artist}</span>}
          </div>

          <span
            className={`rounded-full px-3 py-1 font-mono-tech text-[11px] font-bold backdrop-blur-md ${
              mode === 'karaoke_direct'
                ? 'bg-emerald-500/25 text-emerald-200 ring-1 ring-emerald-400/40'
                : 'bg-[#ff5a1f]/25 text-amber-200 ring-1 ring-[#ff5a1f]/50'
            }`}
          >
            {mode === 'karaoke_direct' ? 'KARAOKE DIRECT (ข้าม AI)' : 'STEM AI 4-CH + LYRICS'}
          </span>
        </div>

        {/* Status Toast */}
        {statusBanner && (
          <div className="absolute left-1/2 top-14 -translate-x-1/2 rounded-full border border-cyan-400/30 bg-slate-950/85 px-4 py-1 text-xs text-cyan-200 shadow-lg backdrop-blur-md">
            {statusBanner}
          </div>
        )}

        {/* Karaoke Synced Lyrics Overlay (shown when in Stem AI mode or when lyrics exist) */}
        {mode === 'stem_ai' && (
          <div className="pointer-events-none absolute inset-x-0 bottom-0 flex flex-col items-center justify-end px-4 pb-5 pt-10 text-center">
            {activeLyric.line ? (
              <div className="max-w-3xl space-y-2">
                {/* Active Karaoke Line with Word-Level Highlight Sweep */}
                <p className="font-display text-2xl font-bold leading-snug tracking-wide drop-shadow-[0_3px_12px_rgba(0,0,0,0.95)] sm:text-3xl md:text-4xl">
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
                                : 'text-white/70'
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
                        )}%, rgba(255,255,255,0.8) ${Math.round(activeLyric.lineProgress * 100)}%)`,
                      }}
                    >
                      {activeLyric.line.text}
                    </span>
                  )}
                </p>

                {/* Next Line Preview */}
                {activeLyric.nextLine && (
                  <p className="text-sm font-medium text-slate-300/80 drop-shadow sm:text-base">
                    {activeLyric.nextLine.text}
                  </p>
                )}
              </div>
            ) : activeLyric.nextLine ? (
              <div className="rounded-xl bg-black/55 px-4 py-2 backdrop-blur-sm">
                <p className="text-xs uppercase tracking-widest text-amber-300">เตรียมร้อง...</p>
                <p className="mt-0.5 text-lg font-semibold text-white">
                  {activeLyric.nextLine.text}
                </p>
              </div>
            ) : (
              <p className="rounded-full bg-black/50 px-3 py-1 text-xs text-slate-400">
                รอเนื้อเพลงซิงค์ (รองรับ LRCLIB + AI Auto-Sync จากแทร็กเสียงร้อง)
              </p>
            )}
          </div>
        )}
      </div>

      {/* Transport & Sync Offset Control Strip */}
      <div className="border-t border-white/10 bg-[#131722] p-3.5">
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
            disabled={!hasAudioLoaded}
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
              disabled={!hasAudioLoaded && mode === 'stem_ai'}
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
              onClick={onLoadDemo}
              className="inline-flex items-center gap-1.5 rounded-xl border border-cyan-400/35 bg-cyan-500/15 px-3 py-2 text-xs font-semibold text-cyan-200 transition hover:bg-cyan-500/25"
            >
              <Sparkles className="h-3.5 w-3.5" />
              ทดสอบเพลง 4 Stems ทันที
            </button>

            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="inline-flex items-center gap-1.5 rounded-xl border border-white/10 bg-white/5 px-3 py-2 text-xs font-medium text-slate-300 transition hover:bg-white/10"
            >
              <Upload className="h-3.5 w-3.5" />
              เปิดไฟล์เพลงในเครื่อง
            </button>
            <input
              ref={fileInputRef}
              type="file"
              accept="audio/*"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) onUploadLocalFile(f);
                e.target.value = '';
              }}
            />
          </div>

          {/* Live Lyrics Sync Offset Controls */}
          <div className="flex items-center gap-1.5 rounded-xl border border-white/10 bg-black/30 px-2.5 py-1.5">
            <span className="text-[11px] text-slate-400">ซิงค์เนื้อ:</span>
            <button
              type="button"
              onClick={() => onAdjustSyncOffset(-100)}
              className="rounded bg-white/8 px-2 py-0.5 font-mono-tech text-xs hover:bg-white/15"
            >
              -0.1s
            </button>
            <button
              type="button"
              onClick={onResetSyncOffset}
              className="min-w-[54px] text-center font-mono-tech text-xs font-semibold text-amber-300"
              title="คลิกเพื่อรีเซ็ต Offset เป็น 0"
            >
              {syncOffsetMs >= 0 ? `+${(syncOffsetMs / 1000).toFixed(1)}s` : `${(syncOffsetMs / 1000).toFixed(1)}s`}
            </button>
            <button
              type="button"
              onClick={() => onAdjustSyncOffset(100)}
              className="rounded bg-white/8 px-2 py-0.5 font-mono-tech text-xs hover:bg-white/15"
            >
              +0.1s
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}
