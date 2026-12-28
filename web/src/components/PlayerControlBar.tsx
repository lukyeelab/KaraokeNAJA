'use client';

import { memo, useEffect, useId, useRef, useState, type CSSProperties } from 'react';
import {
  AudioLines,
  Captions,
  CaptionsOff,
  Cloud,
  ListVideo,
  Loader2,
  Maximize2,
  Mic,
  Minimize2,
  Music2,
  Pause,
  Play,
  Search,
  SkipForward,
  SlidersHorizontal,
  Sparkles,
  Volume2,
  VolumeX,
} from 'lucide-react';
import type { PlaybackClockStore } from '@/lib/audio/playback-clock-store';
import {
  clampLyricsFontScale,
  type LyricsAlignmentMode,
  type QueueMode,
} from '@/lib/types';

export interface PlayerControlBarProps {
  title: string;
  artist: string;
  thumbnailUrl?: string | null;
  mode: QueueMode;
  hasAudioLoaded: boolean;
  isPlaying: boolean;
  canControlPlayback: boolean;
  clockStore: PlaybackClockStore;
  durationSec: number;
  masterVolume: number;
  isFullscreen: boolean;
  showLyricsOverlay: boolean;
  hasLyrics: boolean;
  syncOffsetMs: number;
  lyricsMode?: LyricsAlignmentMode | null;
  isRealigningLyrics?: boolean;
  canRealignLyrics?: boolean;
  syncSavedToCloud?: boolean;
  currentLyricsText?: string;
  lyricsFontScale?: number;
  onLyricsFontScaleChange?: (scale: number) => void;
  embeddedInFullscreen?: boolean;
  hiddenInFullscreen?: boolean;
  searchOpen?: boolean;
  onToggleSearch?: () => void;
  upNextCount?: number;
  upNextOpen?: boolean;
  onToggleUpNext?: () => void;
  mixerOpen?: boolean;
  onToggleMixer?: () => void;
  onPointerEnterBar?: () => void;
  onPointerLeaveBar?: () => void;
  onSyncPopoverToggle?: (open: boolean) => void;
  onTrackClick?: () => void;
  onPlayPause: () => void;
  onSeek: (sec: number) => void;
  onSkipNext: () => void;
  onMasterVolumeChange: (val: number) => void;
  onToggleFullscreen: () => void;
  onToggleLyricsOverlay: () => void;
  onAdjustSyncOffset: (deltaMs: number) => void;
  onResetSyncOffset: () => void;
  onSyncFirstLineHere?: () => void;
  onAiRealignLyrics?: (customLyrics?: string, mode?: 'concert' | 'whisper') => void;
}

function formatClock(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const total = Math.floor(sec);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

interface PlaybackSeekBarProps {
  clockStore: PlaybackClockStore;
  durationSec: number;
  disabled: boolean;
  inputId: string;
  onSeek: (sec: number) => void;
}

const PlaybackSeekBar = memo(function PlaybackSeekBar({
  clockStore,
  durationSec,
  disabled,
  inputId,
  onSeek,
}: PlaybackSeekBarProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const fillRef = useRef<HTMLDivElement | null>(null);
  const isDraggingRef = useRef(false);
  const durationRef = useRef(durationSec);
  durationRef.current = durationSec;

  useEffect(() => {
    const applyTime = (timeSec: number, storeDuration: number) => {
      if (isDraggingRef.current) return;
      const maxDur = Math.max(1, durationRef.current || storeDuration || 1);
      const clamped = Math.max(0, Math.min(timeSec, maxDur));
      if (inputRef.current) {
        inputRef.current.max = String(maxDur);
        inputRef.current.value = String(clamped);
      }
      if (fillRef.current) {
        const ratio = Math.max(0, Math.min(1, clamped / maxDur));
        fillRef.current.style.transform = `scaleX(${ratio.toFixed(4)})`;
      }
    };

    const snap = clockStore.getSnapshot();
    applyTime(snap.currentTimeSec, snap.durationSec);

    return clockStore.subscribeFrame((timeSec, storeDur) => {
      applyTime(timeSec, storeDur);
    });
  }, [clockStore, durationSec]);

  const safeMax = Math.max(1, durationSec);

  return (
    <div className="relative -mt-[14px] w-full px-0 [@media(pointer:coarse)]:-mt-[20px]">
      <label className="sr-only" htmlFor={inputId}>
        เลื่อนตำแหน่งเวลาเพลง
      </label>
      {/* Thin GPU-accelerated progress track centered behind the tall touch hit-target input */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 top-1/2 h-[3px] -translate-y-1/2 overflow-hidden bg-white/15"
      >
        <div
          ref={fillRef}
          className="h-full w-full origin-left bg-[#ff5a1f] will-change-transform"
          style={{ transform: 'scaleX(0)' }}
        />
      </div>
      <input
        ref={inputRef}
        id={inputId}
        type="range"
        min={0}
        max={safeMax}
        step={0.1}
        defaultValue={0}
        disabled={disabled}
        onPointerDown={() => {
          isDraggingRef.current = true;
        }}
        onPointerUp={() => {
          isDraggingRef.current = false;
        }}
        onPointerCancel={() => {
          isDraggingRef.current = false;
        }}
        onBlur={() => {
          isDraggingRef.current = false;
        }}
        onChange={(e) => {
          const val = Number(e.target.value);
          const maxDur = Math.max(1, durationRef.current || 1);
          if (fillRef.current) {
            const ratio = Math.max(0, Math.min(1, val / maxDur));
            fillRef.current.style.transform = `scaleX(${ratio.toFixed(4)})`;
          }
          onSeek(val);
        }}
        className="ytm-seek-slider ytm-seek-slider-overlay relative z-10 disabled:opacity-40"
      />
    </div>
  );
});

interface PlaybackClockTextProps {
  clockStore: PlaybackClockStore;
  durationSec: number;
}

const PlaybackClockText = memo(function PlaybackClockText({
  clockStore,
  durationSec,
}: PlaybackClockTextProps) {
  const [clockState, setClockState] = useState(() => {
    const snap = clockStore.getSnapshot();
    return {
      wholeSec: Math.floor(Math.max(0, snap.currentTimeSec)),
      dur: durationSec || snap.durationSec,
    };
  });

  useEffect(() => {
    const snap = clockStore.getSnapshot();
    setClockState({
      wholeSec: Math.floor(Math.max(0, snap.currentTimeSec)),
      dur: durationSec || snap.durationSec,
    });

    return clockStore.subscribeSecond((wholeSec, storeDur) => {
      const nextDur = durationSec || storeDur;
      setClockState((prev) =>
        prev.wholeSec === wholeSec && prev.dur === nextDur
          ? prev
          : { wholeSec, dur: nextDur }
      );
    });
  }, [clockStore, durationSec]);

  return (
    <span className="hidden font-mono-tech text-xs text-slate-400 tabular-nums sm:inline">
      <span className="text-slate-200">{formatClock(clockState.wholeSec)}</span>
      {' / '}
      {formatClock(clockState.dur)}
    </span>
  );
});

export const PlayerControlBar = memo(function PlayerControlBar({
  title,
  artist,
  thumbnailUrl,
  mode,
  hasAudioLoaded,
  isPlaying,
  canControlPlayback,
  clockStore,
  durationSec,
  masterVolume,
  isFullscreen,
  showLyricsOverlay,
  hasLyrics,
  syncOffsetMs,
  lyricsMode = null,
  isRealigningLyrics = false,
  canRealignLyrics = false,
  syncSavedToCloud = false,
  currentLyricsText = '',
  lyricsFontScale = 1.0,
  onLyricsFontScaleChange,
  embeddedInFullscreen = false,
  hiddenInFullscreen = false,
  searchOpen = false,
  onToggleSearch,
  upNextCount = 0,
  upNextOpen = false,
  onToggleUpNext,
  mixerOpen = false,
  onToggleMixer,
  onPointerEnterBar,
  onPointerLeaveBar,
  onSyncPopoverToggle,
  onTrackClick,
  onPlayPause,
  onSeek,
  onSkipNext,
  onMasterVolumeChange,
  onToggleFullscreen,
  onToggleLyricsOverlay,
  onAdjustSyncOffset,
  onResetSyncOffset,
  onSyncFirstLineHere,
  onAiRealignLyrics,
}: PlayerControlBarProps) {
  const syncPopoverId = useId();
  const prevNonZeroVolRef = useRef(90);
  const [customLyricsText, setCustomLyricsText] = useState('');

  if (masterVolume > 0) {
    prevNonZeroVolRef.current = masterVolume;
  }

  const volumeStyle = {
    '--control-value': String(masterVolume),
    '--attr-min': '0',
    '--attr-max': '100',
    '--slider-fill-color': '#ffffff',
  } as CSSProperties;

  const offsetText =
    syncOffsetMs >= 0
      ? `+${(syncOffsetMs / 1000).toFixed(1)}s`
      : `${(syncOffsetMs / 1000).toFixed(1)}s`;

  const hasCustomOffset = Math.abs(syncOffsetMs) >= 50;

  return (
    <div
      onPointerEnter={embeddedInFullscreen ? onPointerEnterBar : undefined}
      onPointerLeave={embeddedInFullscreen ? onPointerLeaveBar : undefined}
      className={
        embeddedInFullscreen
          ? `absolute inset-x-0 bottom-0 z-30 border-t border-white/10 bg-[#121212]/95 transition-all duration-300 [@media(pointer:fine)]:bg-gradient-to-t [@media(pointer:fine)]:from-black/95 [@media(pointer:fine)]:via-[#0d0f15]/92 [@media(pointer:fine)]:to-[#0d0f15]/82 [@media(pointer:fine)]:backdrop-blur-md ${
              hiddenInFullscreen
                ? 'pointer-events-none translate-y-3 opacity-0'
                : 'translate-y-0 opacity-100'
            }`
          : 'fixed inset-x-0 bottom-0 z-40 border-t border-white/10 bg-[#121212]/95 [@media(pointer:fine)]:bg-[#0f1118]/92 [@media(pointer:fine)]:backdrop-blur-md'
      }
      aria-label="Playback Control Bar"
    >
      {/* Top-Edge Full-Width YouTube Music Seek Scrubber (Zero React re-renders per frame!) */}
      <PlaybackSeekBar
        clockStore={clockStore}
        durationSec={durationSec}
        disabled={!canControlPlayback || durationSec <= 0}
        inputId={`${syncPopoverId}-seek`}
        onSeek={onSeek}
      />

      {/* Main 3-Zone YouTube Music Transport Row */}
      <div className="mx-auto flex h-16 max-w-[1600px] items-center justify-between gap-3 px-3 sm:px-5">
        {/* Left: Transport + Tabular Clock */}
        <div className="flex shrink-0 items-center gap-2 sm:gap-3">
          <button
            type="button"
            onClick={onPlayPause}
            disabled={!canControlPlayback}
            aria-label={isPlaying ? 'หยุดชั่วคราว' : 'เล่นเพลง'}
            title={isPlaying ? 'หยุดชั่วคราว' : 'เล่นเพลง'}
            className="flex h-11 w-11 items-center justify-center rounded-full bg-white text-slate-950 transition hover:bg-slate-200 active:scale-95 disabled:opacity-35 sm:h-10 sm:w-10"
          >
            {isPlaying ? (
              <Pause className="h-5 w-5 fill-current" />
            ) : (
              <Play className="ml-0.5 h-5 w-5 fill-current" />
            )}
          </button>

          <button
            type="button"
            onClick={onSkipNext}
            aria-label="ข้ามไปเพลงถัดไป"
            title="ข้ามไปเพลงถัดไป"
            className="flex h-10 w-10 items-center justify-center rounded-full text-slate-200 transition hover:bg-white/10 hover:text-white active:scale-95"
          >
            <SkipForward className="h-5 w-5" />
          </button>

          <PlaybackClockText clockStore={clockStore} durationSec={durationSec} />
        </div>

        {/* Center: Now Playing Thumbnail + Title & Artist (Clicking returns to Stage if browsing search!) */}
        <div className="flex min-w-0 flex-1 items-center justify-center gap-3">
          <div
            onClick={onTrackClick}
            role={onTrackClick ? 'button' : undefined}
            tabIndex={onTrackClick ? 0 : undefined}
            onKeyDown={
              onTrackClick
                ? (e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      onTrackClick();
                    }
                  }
                : undefined
            }
            title={onTrackClick ? 'กลับไปหน้าเวที' : undefined}
            className={`flex min-w-0 max-w-md items-center gap-3 ${
              onTrackClick ? 'cursor-pointer rounded-xl px-2 py-1 transition hover:bg-white/8' : ''
            }`}
          >
            <div className="relative h-10 w-14 shrink-0 overflow-hidden rounded-md bg-white/8">
              {thumbnailUrl ? (
                /* eslint-disable-next-line @next/next/no-img-element */
                <img src={thumbnailUrl} alt={title} className="h-full w-full object-cover" />
              ) : (
                <div className="flex h-full w-full items-center justify-center text-slate-500">
                  <Music2 className="h-4 w-4" />
                </div>
              )}
            </div>
            <div className="min-w-0">
              <p className="truncate text-sm font-semibold text-white">
                {title || 'ยังไม่ได้เลือกเพลง'}
              </p>
              <div className="flex items-center gap-2 text-xs text-slate-400">
                <span className="truncate">{artist || 'BandBox Karaoke'}</span>
                {hasAudioLoaded && mode === 'stem_ai' && (
                  <span className="hidden shrink-0 rounded bg-white/8 px-1.5 py-0.5 font-mono-tech text-xs text-emerald-300 md:inline">
                    5-CH AI
                  </span>
                )}
              </div>
            </div>
          </div>
        </div>

        {/* Right: Fullscreen Search/Queue/Mixer, 1-Click CC Lyrics Toggle, Sync Popover, Volume, Fullscreen */}
        <div className="flex shrink-0 items-center gap-1 sm:gap-1.5">
          {embeddedInFullscreen && onToggleSearch && (
            <button
              type="button"
              aria-pressed={searchOpen}
              onClick={onToggleSearch}
              title="ค้นหาและเพิ่มเพลงในโหมดเต็มจอ (คีย์ลัด S)"
              className={`inline-flex min-h-[40px] min-w-[40px] items-center justify-center gap-1.5 rounded-lg px-2.5 text-xs font-semibold transition ${
                searchOpen
                  ? 'bg-[#ff5a1f]/25 text-[#ffb085] ring-1 ring-[#ff5a1f]/50'
                  : 'text-slate-200 hover:bg-white/10 hover:text-white'
              }`}
            >
              <Search className="h-4 w-4" />
              <span className="hidden md:inline">ค้นหา</span>
            </button>
          )}

          {embeddedInFullscreen && onToggleUpNext && (
            <button
              type="button"
              aria-pressed={upNextOpen}
              onClick={onToggleUpNext}
              title="เปิด/ซ่อนพรีวิวเพลงถัดไป (คีย์ลัด Q)"
              className={`inline-flex min-h-[40px] min-w-[40px] items-center justify-center gap-1.5 rounded-lg px-2.5 text-xs font-semibold transition ${
                upNextOpen
                  ? 'bg-[#ff5a1f]/25 text-[#ffb085] ring-1 ring-[#ff5a1f]/50'
                  : 'text-slate-200 hover:bg-white/10 hover:text-white'
              }`}
            >
              <ListVideo className="h-4 w-4" />
              <span className="hidden md:inline">คิวถัดไป</span>
              {upNextCount > 0 && (
                <span className="rounded-full bg-white/12 px-1.5 py-0.5 font-mono-tech text-[10px] font-bold text-white">
                  {upNextCount}
                </span>
              )}
            </button>
          )}

          {embeddedInFullscreen && onToggleMixer && (
            <button
              type="button"
              aria-pressed={mixerOpen}
              onClick={onToggleMixer}
              title="เปิด/ปิดมิกเซอร์ 5+1 แทร็ก, คีย์ และความเร็ว (คีย์ลัด X)"
              className={`inline-flex min-h-[40px] min-w-[40px] items-center justify-center gap-1.5 rounded-lg px-2.5 text-xs font-semibold transition ${
                mixerOpen
                  ? 'bg-fuchsia-500/25 text-fuchsia-200 ring-1 ring-fuchsia-400/50'
                  : 'text-slate-200 hover:bg-white/10 hover:text-white'
              }`}
            >
              <AudioLines className="h-4 w-4" />
              <span className="hidden md:inline">มิกเซอร์</span>
            </button>
          )}

          {/* 1-Click CC Toggle (Hides/Shows our Karaoke Lyrics Overlay!) */}
          <button
            type="button"
            aria-pressed={showLyricsOverlay}
            onClick={onToggleLyricsOverlay}
            title={
              showLyricsOverlay
                ? 'ปิดเนื้อร้องคาราโอเกะของเรา (เหมาะเมื่อวิดีโอมีเนื้อร้องอยู่แล้ว)'
                : 'เปิดเนื้อร้องคาราโอเกะของเรา'
            }
            className={`relative inline-flex min-h-[40px] min-w-[40px] items-center justify-center gap-1.5 rounded-lg px-2.5 text-xs font-bold transition ${
              showLyricsOverlay
                ? 'bg-white/14 text-white hover:bg-white/20'
                : 'bg-transparent text-slate-400 hover:bg-white/8 hover:text-slate-200'
            }`}
          >
            {showLyricsOverlay ? (
              <Captions className="h-4 w-4 text-white" />
            ) : (
              <CaptionsOff className="h-4 w-4 text-slate-400" />
            )}
            <span>CC</span>
            {showLyricsOverlay && (
              <span
                aria-hidden="true"
                className="absolute inset-x-2 bottom-0.5 h-0.5 rounded-full bg-[#ff5a1f]"
              />
            )}
          </button>

          {/* Lyrics Sync Popover Trigger (Keeps main bar clean — zero 10-button clutter!) */}
          {mode === 'stem_ai' && (
            <>
              <button
                type="button"
                popoverTarget={syncPopoverId}
                title="ปรับจังหวะซิงค์เนื้อร้อง หรือสั่ง AI จับซับคอนเสิร์ตใหม่"
                className={`inline-flex min-h-[40px] min-w-[40px] items-center justify-center gap-1.5 rounded-lg px-2.5 text-xs font-semibold transition ${
                  isRealigningLyrics
                    ? 'bg-cyan-500/20 text-cyan-200'
                    : hasCustomOffset || lyricsMode === 'concert' || lyricsMode === 'whisper'
                      ? 'bg-white/10 text-amber-200 hover:bg-white/15'
                      : 'text-slate-300 hover:bg-white/10 hover:text-white'
                }`}
              >
                {isRealigningLyrics ? (
                  <Loader2 className="h-4 w-4 animate-spin text-cyan-300" />
                ) : (
                  <SlidersHorizontal className="h-4 w-4" />
                )}
                <span className="hidden sm:inline">
                  {hasCustomOffset ? offsetText : 'ซิงค์เนื้อ'}
                </span>
              </button>

              {/* Native Popover Panel for Fine Sync & AI Concert Sync */}
              <div
                id={syncPopoverId}
                popover="auto"
                onToggle={(e) => {
                  const ne = e.nativeEvent as Event & { newState?: string };
                  const isOpen = ne.newState
                    ? ne.newState === 'open'
                    : e.currentTarget.matches(':popover-open');
                  onSyncPopoverToggle?.(isOpen);
                }}
                className="sync-popover"
              >
                <div className="space-y-3 p-4">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-bold text-white">ปรับจังหวะซิงค์เนื้อร้อง</span>
                    <div className="flex items-center gap-1.5">
                      {lyricsMode === 'concert' && (
                        <span className="rounded bg-emerald-500/20 px-2 py-0.5 text-xs font-semibold text-emerald-200">
                          AI คอนเสิร์ต ✓
                        </span>
                      )}
                      {lyricsMode === 'whisper' && (
                        <span className="rounded bg-fuchsia-500/20 px-2 py-0.5 text-xs font-semibold text-fuchsia-200">
                          AI ถอดเสียง ✓
                        </span>
                      )}
                      {syncSavedToCloud && (
                        <span className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-300">
                          <Cloud className="h-3.5 w-3.5" />
                          จำค่าแล้ว
                        </span>
                      )}
                    </div>
                  </div>

                  {/* Offset Coarse / Fine Row */}
                  <div className="flex items-center justify-between gap-1 rounded-xl border border-white/10 bg-black/35 p-2">
                    <button
                      type="button"
                      onClick={() => onAdjustSyncOffset(-5000)}
                      className="rounded-lg bg-white/8 px-2 py-1.5 font-mono-tech text-xs text-slate-200 hover:bg-white/15"
                    >
                      -5s
                    </button>
                    <button
                      type="button"
                      onClick={() => onAdjustSyncOffset(-1000)}
                      className="rounded-lg bg-white/8 px-2 py-1.5 font-mono-tech text-xs text-slate-200 hover:bg-white/15"
                    >
                      -1s
                    </button>
                    <button
                      type="button"
                      onClick={() => onAdjustSyncOffset(-100)}
                      className="rounded-lg bg-white/8 px-2 py-1.5 font-mono-tech text-xs text-slate-200 hover:bg-white/15"
                    >
                      -0.1s
                    </button>
                    <button
                      type="button"
                      onClick={onResetSyncOffset}
                      title="คลิกเพื่อรีเซ็ตเป็น 0.0s"
                      className="min-w-[54px] rounded-lg px-1.5 py-1.5 text-center font-mono-tech text-xs font-bold text-amber-300 hover:bg-white/10"
                    >
                      {offsetText}
                    </button>
                    <button
                      type="button"
                      onClick={() => onAdjustSyncOffset(100)}
                      className="rounded-lg bg-white/8 px-2 py-1.5 font-mono-tech text-xs text-slate-200 hover:bg-white/15"
                    >
                      +0.1s
                    </button>
                    <button
                      type="button"
                      onClick={() => onAdjustSyncOffset(1000)}
                      className="rounded-lg bg-white/8 px-2 py-1.5 font-mono-tech text-xs text-slate-200 hover:bg-white/15"
                    >
                      +1s
                    </button>
                    <button
                      type="button"
                      onClick={() => onAdjustSyncOffset(5000)}
                      className="rounded-lg bg-white/8 px-2 py-1.5 font-mono-tech text-xs text-slate-200 hover:bg-white/15"
                    >
                      +5s
                    </button>
                  </div>

                  {/* Quick Per-Room Subtitle Font Size Control (A- / 100% / A+) */}
                  {onLyricsFontScaleChange && (
                    <div className="flex items-center justify-between gap-2 rounded-xl border border-white/10 bg-black/35 px-3 py-2">
                      <span className="text-xs font-semibold text-slate-200">ขนาดซับห้องนี้</span>
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() =>
                            onLyricsFontScaleChange(
                              clampLyricsFontScale(lyricsFontScale - 0.1)
                            )
                          }
                          className="rounded-lg bg-white/8 px-2.5 py-1 font-mono-tech text-xs font-bold text-slate-200 hover:bg-white/15"
                        >
                          A-
                        </button>
                        <button
                          type="button"
                          onClick={() => onLyricsFontScaleChange(1.0)}
                          title="รีเซ็ตขนาดซับเป็น 100%"
                          className="min-w-[52px] rounded-lg px-2 py-1 text-center font-mono-tech text-xs font-bold text-[#ff8c3a] hover:bg-white/10"
                        >
                          {Math.round(clampLyricsFontScale(lyricsFontScale) * 100)}%
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            onLyricsFontScaleChange(
                              clampLyricsFontScale(lyricsFontScale + 0.1)
                            )
                          }
                          className="rounded-lg bg-white/8 px-2.5 py-1 font-mono-tech text-xs font-bold text-slate-200 hover:bg-white/15"
                        >
                          A+
                        </button>
                      </div>
                    </div>
                  )}

                  {/* Quick 1-Tap, AI Hybrid Concert & Pure Whisper Actions */}
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    {hasLyrics && onSyncFirstLineHere && (
                      <button
                        type="button"
                        onClick={onSyncFirstLineHere}
                        className="rounded-xl border border-amber-400/30 bg-amber-500/15 px-3 py-2 text-xs font-semibold text-amber-200 transition hover:bg-amber-500/25"
                      >
                        ท่อนแรกเริ่มตรงนี้
                      </button>
                    )}
                    {onAiRealignLyrics && (
                      <button
                        type="button"
                        disabled={!canRealignLyrics || isRealigningLyrics}
                        onClick={() => onAiRealignLyrics(undefined, 'concert')}
                        title="ผสมเนื้อเพลงจริงเป็นหลัก + AI เติมท่อนที่ขาดและตัดเสียงคุยคอนเสิร์ต + ซิงค์ทุกคำ"
                        className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-cyan-400/35 bg-cyan-500/15 px-3 py-2 text-xs font-semibold text-cyan-200 transition hover:bg-cyan-500/25 disabled:opacity-40"
                      >
                        {isRealigningLyrics ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Sparkles className="h-3.5 w-3.5" />
                        )}
                        {isRealigningLyrics ? 'AI กำลังซิงค์...' : 'AI ซิงค์เสียงร้อง'}
                      </button>
                    )}
                    {onAiRealignLyrics && (
                      <button
                        type="button"
                        disabled={!canRealignLyrics || isRealigningLyrics}
                        onClick={() => onAiRealignLyrics(undefined, 'whisper')}
                        title="ให้ AI ฟังเสียงร้องที่แยกแล้วและถอดเป็นเนื้อเพลงคาราโอเกะใหม่โดยตรง (เหมาะกับคอนเสิร์ต/เปลี่ยนเนื้อ/หาเนื้อไม่เจอ)"
                        className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-fuchsia-400/35 bg-fuchsia-500/15 px-3 py-2 text-xs font-semibold text-fuchsia-200 transition hover:bg-fuchsia-500/25 disabled:opacity-40 sm:col-span-2"
                      >
                        {isRealigningLyrics ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Mic className="h-3.5 w-3.5" />
                        )}
                        {isRealigningLyrics ? 'AI กำลังถอดเสียง...' : 'AI ถอดเนื้อจากเสียงร้อง'}
                      </button>
                    )}
                  </div>

                  {/* Per-Song Custom Lyrics Input (Forced Alignment directly on pasted/edited lyrics) */}
                  {onAiRealignLyrics && (
                    <details className="rounded-xl border border-white/10 bg-black/30 px-3 py-2 text-xs">
                      <summary className="cursor-pointer select-none font-semibold text-slate-300 hover:text-white">
                        วางหรือแก้เนื้อเพลงเฉพาะเพลงนี้ (ถ้าเนื้อไม่ตรง)
                      </summary>
                      <div className="mt-2 space-y-2">
                        {currentLyricsText.trim().length > 0 && (
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-[11px] text-slate-400">
                              แก้คำผิดจากเนื้อที่ AI ถอดแล้วซิงค์ใหม่ได้ทันที
                            </span>
                            <button
                              type="button"
                              onClick={() => setCustomLyricsText(currentLyricsText)}
                              className="shrink-0 rounded-lg border border-white/15 bg-white/8 px-2.5 py-1 text-[11px] font-semibold text-slate-200 transition hover:bg-white/16 hover:text-white"
                            >
                              ดึงเนื้อปัจจุบันมาแก้
                            </button>
                          </div>
                        )}
                        <textarea
                          rows={4}
                          value={customLyricsText}
                          onChange={(e) => setCustomLyricsText(e.target.value)}
                          placeholder="วางเนื้อเพลงของเวอร์ชันนี้ทีละบรรทัด..."
                          className="w-full resize-y rounded-lg border border-white/12 bg-[#0d1018] p-2 text-base text-white placeholder:text-slate-500 focus:border-cyan-400/50 focus:outline-none [@media(pointer:fine)]:text-xs"
                        />
                        <button
                          type="button"
                          disabled={
                            !canRealignLyrics ||
                            isRealigningLyrics ||
                            customLyricsText.trim().length < 4
                          }
                          onClick={() => {
                            const cleaned = customLyricsText.trim();
                            if (!cleaned) return;
                            onAiRealignLyrics(cleaned, 'concert');
                          }}
                          className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-cyan-500/20 px-3 py-1.5 text-xs font-bold text-cyan-100 ring-1 ring-cyan-400/35 transition hover:bg-cyan-500/30 disabled:opacity-40"
                        >
                          {isRealigningLyrics ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <Sparkles className="h-3.5 w-3.5" />
                          )}
                          AI ซิงค์จากเนื้อที่วาง
                        </button>
                      </div>
                    </details>
                  )}
                </div>
              </div>
            </>
          )}

          {/* Compact Volume Control */}
          <div className="hidden items-center gap-1.5 md:flex">
            <button
              type="button"
              onClick={() =>
                onMasterVolumeChange(masterVolume > 0 ? 0 : prevNonZeroVolRef.current || 90)
              }
              aria-label={masterVolume === 0 ? 'เปิดเสียง' : 'ปิดเสียง'}
              className="flex h-10 w-10 items-center justify-center rounded-full text-slate-300 transition hover:bg-white/10 hover:text-white"
            >
              {masterVolume === 0 ? (
                <VolumeX className="h-4 w-4 text-rose-300" />
              ) : (
                <Volume2 className="h-4 w-4" />
              )}
            </button>
            <input
              type="range"
              min={0}
              max={100}
              step={1}
              value={masterVolume}
              aria-label="ระดับเสียงหลัก"
              onChange={(e) => onMasterVolumeChange(Number(e.target.value))}
              className="ytm-seek-slider !w-20"
              style={volumeStyle}
            />
          </div>

          {/* Fullscreen Toggle */}
          <button
            type="button"
            onClick={onToggleFullscreen}
            aria-label={isFullscreen ? 'ออกจากเต็มจอ' : 'ขยายเต็มจอ'}
            title={isFullscreen ? 'ออกจากเต็มจอ' : 'ขยายวิดีโอเต็มจอ'}
            className="flex h-10 w-10 items-center justify-center rounded-full text-slate-300 transition hover:bg-white/10 hover:text-white"
          >
            {isFullscreen ? (
              <Minimize2 className="h-4 w-4" />
            ) : (
              <Maximize2 className="h-4 w-4" />
            )}
          </button>
        </div>
      </div>
    </div>
  );
});
