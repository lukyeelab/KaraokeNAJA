'use client';

import { memo, useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import {
  AudioLines,
  Check,
  ChevronDown,
  CornerDownRight,
  Library,
  ListVideo,
  Loader2,
  Lock,
  Music2,
  Play,
  Plus,
  QrCode,
  RotateCcw,
  Search,
  Sparkles,
  Unlock,
  X,
  Youtube,
} from 'lucide-react';
import {
  getVoiceCoverKey,
  getVoiceCoverLabel,
  type AudioFormat,
  type MixerChannelName,
  type MixerFlags,
  type MixerLevels,
  type QueueItem,
  type SlimQueueSong,
  type SongStatus,
  type VoiceCoverFile,
} from '@/lib/types';
import type { YouTubeSearchItem } from '@/lib/youtube-search';
import type { SongSubmitPayload } from './YouTubeMusicSearchBar';

function formatClock(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return '';
  const total = Math.floor(sec);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export interface FullscreenUpNextShelfProps {
  items: QueueItem[];
  cachedKeys?: Set<string>;
  onPlayItem: (queueItemId: string) => void;
  onHide: () => void;
  onAddSong?: () => void;
  onPointerEnter?: () => void;
  onPointerLeave?: () => void;
}

export const FullscreenUpNextShelf = memo(function FullscreenUpNextShelf({
  items,
  cachedKeys,
  onPlayItem,
  onHide,
  onAddSong,
  onPointerEnter,
  onPointerLeave,
}: FullscreenUpNextShelfProps) {
  const previewItems = items.slice(0, 6);

  return (
    <div
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      aria-label="เพลงถัดไปในคิว"
      className="absolute inset-x-3 bottom-[84px] z-30 mx-auto max-w-[1440px] rounded-2xl border border-white/14 bg-[#0b0d14]/95 p-3.5 shadow-2xl sm:inset-x-5 [@media(pointer:fine)]:bg-[#0b0d14]/90 [@media(pointer:fine)]:backdrop-blur-md"
    >
      <div className="mb-2.5 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <ListVideo className="h-4 w-4 text-[#ff7a2f]" />
          <span className="text-xs font-bold tracking-wide text-white sm:text-sm">
            เพลงถัดไปในคิว ({items.length})
          </span>
          <span className="hidden text-xs text-slate-400 sm:inline">
            • คลิกที่ปกเพื่อสลับไปเล่นทันที
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          {onAddSong && (
            <button
              type="button"
              onClick={onAddSong}
              className="inline-flex min-h-[40px] items-center gap-1 rounded-full border border-white/15 bg-white/8 px-3.5 text-xs font-semibold text-white transition hover:bg-white/16 active:scale-[0.98]"
            >
              <Plus className="h-3.5 w-3.5" />
              เพิ่มเพลง
            </button>
          )}
          <button
            type="button"
            onClick={onHide}
            aria-label="ซ่อนแถบเพลงถัดไป"
            className="inline-flex min-h-[40px] items-center gap-1 rounded-full border border-white/12 bg-white/6 px-3 text-xs font-semibold text-slate-300 transition hover:bg-white/14 hover:text-white active:scale-[0.98]"
          >
            <ChevronDown className="h-3.5 w-3.5" />
            ซ่อน
          </button>
        </div>
      </div>

      {previewItems.length > 0 ? (
        <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-6">
          {previewItems.map((item, idx) => {
            const isCached = cachedKeys?.has(item.song.canonicalKey) ?? false;
            const isReady =
              item.song.status === 'ready' || isCached || item.mode === 'karaoke_direct';
            const isProcessing =
              item.song.status === 'processing_lane1' ||
              item.song.status === 'processing_lane2';
            const durText = formatClock(item.song.durationSec);

            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onPlayItem(item.id)}
                className="card-deferred group flex flex-col overflow-hidden rounded-xl border border-white/10 bg-white/[0.04] text-left transition hover:border-[#ff5a1f]/60 hover:bg-white/[0.09] active:scale-[0.98] focus-visible:outline-2 focus-visible:outline-[#ff5a1f]"
              >
                <div className="relative aspect-video w-full overflow-hidden bg-black/60">
                  {item.song.thumbnailUrl ? (
                    /* eslint-disable-next-line @next/next/no-img-element */
                    <img
                      src={item.song.thumbnailUrl}
                      alt={item.song.title}
                      loading="lazy"
                      decoding="async"
                      className="h-full w-full object-cover transition duration-300 [@media(hover:hover)]:group-hover:scale-105"
                    />
                  ) : (
                    <div className="flex h-full w-full items-center justify-center text-slate-500">
                      <Music2 className="h-6 w-6" />
                    </div>
                  )}

                  {/* Rank Badge */}
                  <span className="absolute left-1.5 top-1.5 rounded bg-black/80 px-1.5 py-0.5 font-mono-tech text-[10px] font-bold text-white">
                    #{idx + 1}
                  </span>

                  {/* Status Dot */}
                  <span
                    title={isReady ? 'พร้อมเล่นทันที' : isProcessing ? 'AI กำลังแยกเสียง' : 'รอคิวแยกเสียง'}
                    className={`absolute right-1.5 top-1.5 h-2 w-2 rounded-full ring-2 ring-black/60 ${
                      isReady
                        ? 'bg-emerald-400'
                        : isProcessing
                          ? 'animate-pulse bg-amber-400'
                          : 'bg-slate-400'
                    }`}
                  />

                  {/* Duration Badge */}
                  {durText && (
                    <span className="absolute bottom-1.5 right-1.5 rounded bg-black/80 px-1.5 py-0.5 font-mono-tech text-[10px] font-semibold text-slate-100">
                      {durText}
                    </span>
                  )}

                  {/* Hover Play Overlay */}
                  <div className="absolute inset-0 flex items-center justify-center bg-black/35 opacity-0 transition group-hover:opacity-100">
                    <span className="flex h-9 w-9 items-center justify-center rounded-full bg-[#ff5a1f] text-white shadow-lg">
                      <Play className="ml-0.5 h-4 w-4 fill-current" />
                    </span>
                  </div>
                </div>

                <div className="p-2">
                  <p className="truncate text-xs font-semibold text-white">
                    {item.song.title}
                  </p>
                  <p className="mt-0.5 truncate text-[11px] text-slate-400">
                    {item.song.artist || item.requestedBy || 'BandBox Karaoke'}
                  </p>
                </div>
              </button>
            );
          })}
        </div>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-dashed border-white/12 bg-white/[0.03] px-4 py-3">
          <span className="text-xs text-slate-300">
            ยังไม่มีเพลงถัดไปในคิว — เพิ่มเพลงเพื่อดูพรีวิวและเล่นต่อเนื่องได้เลย
          </span>
          {onAddSong && (
            <button
              type="button"
              onClick={onAddSong}
              className="inline-flex items-center gap-1.5 rounded-full bg-[#ff5a1f] px-3.5 py-1.5 text-xs font-bold text-white transition hover:bg-[#ff6d38]"
            >
              <Plus className="h-3.5 w-3.5" />
              เพิ่มเพลงเข้าคิว
            </button>
          )}
        </div>
      )}
    </div>
  );
});

export interface FullscreenMixerControlProps {
  levels: MixerLevels;
  muted: MixerFlags;
  solo: MixerFlags;
  pitchSemitones: number;
  lockDrumsPitch: boolean;
  hasBackingVocalLoaded?: boolean;
  hasAiVocalLoaded: boolean;
  songStatus: SongStatus | null;
  isDispatchingAi?: boolean;
  voiceCovers: VoiceCoverFile[];
  activeVoiceId: string | null;
  loadingVoiceId?: string | null;
  isSwappingVoice?: boolean;
  onLevelChange: (ch: MixerChannelName, val: number) => void;
  onToggleMute: (ch: MixerChannelName) => void;
  onToggleSolo: (ch: MixerChannelName) => void;
  onPitchChange: (semi: number) => void;
  onTempoChange: (rate: number) => void;
  onToggleLockDrumsPitch: () => void;
  onResetAll: () => void;
  onSelectVoice: (coverKey: string | null) => void;
  onApplyVocalBlend?: (preset: 'duet' | 'solo_ai' | 'orig_only') => void;
  onTriggerAiSeparation?: () => void;
}

interface FullscreenMixerDrawerProps extends FullscreenMixerControlProps {
  tempoRate: number;
  engineLoaded: boolean;
  disabled: boolean;
  onOpenVoiceStudio?: () => void;
  onOpenAddSong?: () => void;
  onOpenQr?: () => void;
  onClose: () => void;
  onPointerEnter?: () => void;
  onPointerLeave?: () => void;
}

const CHANNEL_META: Array<{
  key: MixerChannelName;
  label: string;
  sub: string;
  color: string;
  textClass: string;
}> = [
  {
    key: 'vocals',
    label: 'VOCALS',
    sub: 'เสียงนักร้องหลัก',
    color: '#ff7a2f',
    textClass: 'text-orange-300',
  },
  {
    key: 'backing_vocals',
    label: 'BACKING',
    sub: 'เสียงคอรัส/ประสาน',
    color: '#a78bfa',
    textClass: 'text-violet-300',
  },
  {
    key: 'ai_vocals',
    label: 'AI VOCALS',
    sub: 'เสียงโคลน AI',
    color: '#e879f9',
    textClass: 'text-fuchsia-300',
  },
  {
    key: 'guitar',
    label: 'GUITAR',
    sub: 'กีตาร์',
    color: '#22d3ee',
    textClass: 'text-cyan-300',
  },
  {
    key: 'drums',
    label: 'DRUMS',
    sub: 'กลอง',
    color: '#fb7185',
    textClass: 'text-rose-300',
  },
  {
    key: 'others',
    label: 'OTHERS',
    sub: 'เบส / คีย์บอร์ด / อื่นๆ',
    color: '#a78bfa',
    textClass: 'text-violet-300',
  },
];

export const FullscreenMixerDrawer = memo(function FullscreenMixerDrawer({
  levels,
  muted,
  solo,
  pitchSemitones,
  tempoRate,
  lockDrumsPitch,
  engineLoaded,
  hasBackingVocalLoaded = false,
  hasAiVocalLoaded,
  disabled,
  songStatus,
  isDispatchingAi = false,
  voiceCovers,
  activeVoiceId,
  loadingVoiceId = null,
  isSwappingVoice = false,
  onLevelChange,
  onToggleMute,
  onToggleSolo,
  onPitchChange,
  onTempoChange,
  onToggleLockDrumsPitch,
  onResetAll,
  onSelectVoice,
  onApplyVocalBlend,
  onTriggerAiSeparation,
  onOpenVoiceStudio,
  onOpenAddSong,
  onOpenQr,
  onClose,
  onPointerEnter,
  onPointerLeave,
}: FullscreenMixerDrawerProps) {
  const canMix = engineLoaded && !disabled;

  return (
    <aside
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      aria-label="สตูดิโอมิกเซอร์เต็มจอ"
      className="absolute bottom-[84px] right-3 z-30 flex max-h-[calc(100vh-116px)] w-[min(94vw,420px)] flex-col overflow-hidden rounded-2xl border border-white/15 bg-[#0c0f18]/95 shadow-2xl sm:right-5 [@media(pointer:fine)]:bg-[#0c0f18]/92 [@media(pointer:fine)]:backdrop-blur-md"
    >
      {/* Header */}
      <div className="flex items-center justify-between gap-2 border-b border-white/10 px-4 py-3">
        <div className="flex items-center gap-2">
          <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-[#ff5a1f]/20 text-[#ff7a2f]">
            <AudioLines className="h-4 w-4" />
          </span>
          <div>
            <p className="text-xs font-bold text-white">สตูดิโอมิกเซอร์ (5+1 CH)</p>
            <p className="text-[11px] text-slate-400">
              {canMix ? 'ปรับสเต็ม คีย์ และความเร็วสดได้ทันที' : 'รอเสียง Stem AI พร้อมใช้งาน'}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={onResetAll}
            disabled={!canMix}
            title="รีเซ็ตทุกแทร็ก คีย์ และความเร็ว"
            className="inline-flex min-h-[40px] items-center gap-1 rounded-lg border border-white/12 bg-white/6 px-3 text-[11px] font-semibold text-slate-200 transition hover:bg-white/14 disabled:opacity-35"
          >
            <RotateCcw className="h-3 w-3" />
            รีเซ็ต
          </button>
          <button
            type="button"
            onClick={onClose}
            aria-label="ปิดมิกเซอร์"
            className="flex min-h-[40px] min-w-[40px] items-center justify-center rounded-lg text-slate-400 transition hover:bg-white/10 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      {/* Scrollable Studio Body */}
      <div className="space-y-3.5 overflow-y-auto p-4">
        {/* Trigger AI separation if not ready yet */}
        {!engineLoaded && !disabled && songStatus !== 'ready' && onTriggerAiSeparation && (
          <button
            type="button"
            disabled={isDispatchingAi}
            onClick={onTriggerAiSeparation}
            className="flex w-full items-center justify-center gap-2 rounded-xl border border-amber-400/35 bg-amber-500/15 px-3 py-2 text-xs font-bold text-amber-200 transition hover:bg-amber-500/25 disabled:opacity-50"
          >
            {isDispatchingAi ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Sparkles className="h-3.5 w-3.5" />
            )}
            {isDispatchingAi ? 'กำลังส่งคิวแยกเสียง AI...' : 'สั่ง AI แยกเสียง 5 แทร็กเพลงนี้'}
          </button>
        )}

        {/* Channel Faders */}
        <div className="space-y-2.5">
          {CHANNEL_META.map((ch) => {
            const isAi = ch.key === 'ai_vocals';
            const isBacking = ch.key === 'backing_vocals';
            const channelDisabled =
              !canMix || (isAi && !hasAiVocalLoaded) || (isBacking && !hasBackingVocalLoaded);
            const val = levels[ch.key] ?? 0;
            const isMuted = muted[ch.key] ?? false;
            const isSolo = solo[ch.key] ?? false;

            const maxSlider = isAi ? 150 : 100;
            const sliderStyle = {
              '--control-value': String(val),
              '--attr-min': '0',
              '--attr-max': String(maxSlider),
              '--slider-fill-color': ch.color,
            } as CSSProperties;

            return (
              <div
                key={ch.key}
                className={`rounded-xl border border-white/8 bg-white/[0.03] px-3 py-2 ${
                  channelDisabled ? 'opacity-50' : ''
                }`}
              >
                <div className="mb-1.5 flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-baseline gap-1.5">
                    <span className={`font-mono-tech text-xs font-bold ${ch.textClass}`}>
                      {ch.label}
                    </span>
                    <span className="truncate text-[11px] text-slate-400">
                      {isAi && !hasAiVocalLoaded
                        ? 'ยังไม่โหลดเวอร์ชันเสียง'
                        : isBacking && !hasBackingVocalLoaded
                          ? 'ยังไม่มีแทร็กคอรัส'
                          : ch.sub}
                    </span>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <span className="w-9 text-right font-mono-tech text-xs font-bold text-white tabular-nums">
                      {Math.round(val)}%
                    </span>
                    <button
                      type="button"
                      disabled={channelDisabled}
                      onClick={() => onToggleMute(ch.key)}
                      className={`flex min-h-[36px] min-w-[36px] items-center justify-center rounded text-[11px] font-bold transition [@media(pointer:fine)]:min-h-[28px] [@media(pointer:fine)]:min-w-[28px] ${
                        isMuted
                          ? 'bg-rose-500 text-white'
                          : 'bg-white/8 text-slate-300 hover:bg-white/16'
                      }`}
                    >
                      M
                    </button>
                    <button
                      type="button"
                      disabled={channelDisabled}
                      onClick={() => onToggleSolo(ch.key)}
                      className={`flex min-h-[36px] min-w-[36px] items-center justify-center rounded text-[11px] font-bold transition [@media(pointer:fine)]:min-h-[28px] [@media(pointer:fine)]:min-w-[28px] ${
                        isSolo
                          ? 'bg-amber-400 text-slate-950'
                          : 'bg-white/8 text-slate-300 hover:bg-white/16'
                      }`}
                    >
                      S
                    </button>
                  </div>
                </div>

                <input
                  type="range"
                  min={0}
                  max={maxSlider}
                  step={1}
                  disabled={channelDisabled}
                  value={val}
                  aria-label={`ระดับเสียง ${ch.label}`}
                  onChange={(e) => onLevelChange(ch.key, Number(e.target.value))}
                  className="ytm-seek-slider"
                  style={sliderStyle}
                />
              </div>
            );
          })}
        </div>

        {/* AI Voice Covers & Duet Blend Presets */}
        {(voiceCovers.length > 0 || hasAiVocalLoaded) && (
          <div className="space-y-2 rounded-xl border border-fuchsia-400/20 bg-fuchsia-500/[0.06] p-3">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-bold text-fuchsia-200">
                สลับเสียงโคลน AI &amp; โหมดร้องคู่
              </span>
              {isSwappingVoice && (
                <span className="inline-flex items-center gap-1 text-[11px] text-fuchsia-300">
                  <Loader2 className="h-3 w-3 animate-spin" />
                  กำลังโหลด...
                </span>
              )}
            </div>

            {voiceCovers.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {voiceCovers.map((cov) => {
                  const covKey = getVoiceCoverKey(cov);
                  const active = activeVoiceId === covKey;
                  const loadingThis = loadingVoiceId === covKey;
                  return (
                    <button
                      key={covKey}
                      type="button"
                      disabled={!canMix || (isSwappingVoice && !loadingThis)}
                      onClick={() => onSelectVoice(active ? null : covKey)}
                      className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-semibold transition ${
                        loadingThis
                          ? 'animate-pulse bg-fuchsia-500/40 text-white ring-1 ring-fuchsia-300'
                          : active
                            ? 'bg-fuchsia-500 text-white shadow'
                            : 'border border-white/12 bg-white/6 text-slate-200 hover:bg-white/14'
                      }`}
                    >
                      {loadingThis && <Loader2 className="h-3 w-3 animate-spin" />}
                      {getVoiceCoverLabel(cov)}
                    </button>
                  );
                })}
                {hasAiVocalLoaded && (
                  <button
                    type="button"
                    disabled={isSwappingVoice}
                    onClick={() => onSelectVoice(null)}
                    className="rounded-full border border-white/12 bg-white/5 px-2.5 py-1 text-[11px] text-slate-300 hover:bg-white/12"
                  >
                    ปิดแทร็ก AI
                  </button>
                )}
              </div>
            )}

            {hasAiVocalLoaded && onApplyVocalBlend && (
              <div className="grid grid-cols-3 gap-1.5 pt-0.5">
                <button
                  type="button"
                  onClick={() => onApplyVocalBlend('duet')}
                  className="rounded-lg border border-fuchsia-400/35 bg-fuchsia-500/20 px-2 py-1.5 text-[11px] font-bold text-fuchsia-100 hover:bg-fuchsia-500/30"
                >
                  ร้องคู่ (Duet)
                </button>
                <button
                  type="button"
                  onClick={() => onApplyVocalBlend('solo_ai')}
                  className="rounded-lg border border-white/12 bg-white/8 px-2 py-1.5 text-[11px] font-semibold text-white hover:bg-white/16"
                >
                  AI เดี่ยว
                </button>
                <button
                  type="button"
                  onClick={() => onApplyVocalBlend('orig_only')}
                  className="rounded-lg border border-white/12 bg-white/8 px-2 py-1.5 text-[11px] font-semibold text-slate-200 hover:bg-white/16"
                >
                  ต้นฉบับ
                </button>
              </div>
            )}
          </div>
        )}

        {/* Pitch & Tempo Studio Controls */}
        <div className="grid grid-cols-1 gap-2.5 rounded-xl border border-white/10 bg-white/[0.03] p-3">
          {/* Pitch */}
          <div>
            <div className="mb-1.5 flex items-center justify-between">
              <span className="text-xs font-semibold text-slate-200">ปรับคีย์ (Pitch)</span>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  disabled={!canMix || pitchSemitones <= -6}
                  onClick={() => onPitchChange(Math.max(-6, pitchSemitones - 1))}
                  className="rounded bg-white/10 px-2 py-0.5 font-mono-tech text-xs text-white hover:bg-white/20 disabled:opacity-35"
                >
                  -1
                </button>
                <button
                  type="button"
                  disabled={!canMix}
                  onClick={() => onPitchChange(0)}
                  className="min-w-[44px] rounded bg-white/8 px-2 py-0.5 text-center font-mono-tech text-xs font-bold text-amber-300 hover:bg-white/16"
                >
                  {pitchSemitones > 0 ? `+${pitchSemitones}` : pitchSemitones} st
                </button>
                <button
                  type="button"
                  disabled={!canMix || pitchSemitones >= 6}
                  onClick={() => onPitchChange(Math.min(6, pitchSemitones + 1))}
                  className="rounded bg-white/10 px-2 py-0.5 font-mono-tech text-xs text-white hover:bg-white/20 disabled:opacity-35"
                >
                  +1
                </button>
              </div>
            </div>
            <input
              type="range"
              min={-6}
              max={6}
              step={1}
              disabled={!canMix}
              value={pitchSemitones}
              aria-label="ปรับคีย์เพลง"
              onChange={(e) => onPitchChange(Number(e.target.value))}
              className="ytm-seek-slider"
              style={
                {
                  '--control-value': String(pitchSemitones + 6),
                  '--attr-min': '0',
                  '--attr-max': '12',
                  '--slider-fill-color': '#f59e0b',
                } as CSSProperties
              }
            />
          </div>

          {/* Tempo */}
          <div>
            <div className="mb-1.5 flex items-center justify-between">
              <span className="text-xs font-semibold text-slate-200">ความเร็ว (Tempo)</span>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  disabled={!canMix || tempoRate <= 0.75}
                  onClick={() =>
                    onTempoChange(Math.max(0.75, Math.round((tempoRate - 0.05) * 100) / 100))
                  }
                  className="rounded bg-white/10 px-2 py-0.5 font-mono-tech text-xs text-white hover:bg-white/20 disabled:opacity-35"
                >
                  -5%
                </button>
                <button
                  type="button"
                  disabled={!canMix}
                  onClick={() => onTempoChange(1)}
                  className="min-w-[50px] rounded bg-white/8 px-2 py-0.5 text-center font-mono-tech text-xs font-bold text-cyan-300 hover:bg-white/16"
                >
                  {tempoRate.toFixed(2)}x
                </button>
                <button
                  type="button"
                  disabled={!canMix || tempoRate >= 1.25}
                  onClick={() =>
                    onTempoChange(Math.min(1.25, Math.round((tempoRate + 0.05) * 100) / 100))
                  }
                  className="rounded bg-white/10 px-2 py-0.5 font-mono-tech text-xs text-white hover:bg-white/20 disabled:opacity-35"
                >
                  +5%
                </button>
              </div>
            </div>
            <input
              type="range"
              min={0.75}
              max={1.25}
              step={0.05}
              disabled={!canMix}
              value={tempoRate}
              aria-label="ความเร็วเพลง"
              onChange={(e) => onTempoChange(Number(e.target.value))}
              className="ytm-seek-slider"
              style={
                {
                  '--control-value': String(Math.round((tempoRate - 0.75) * 100)),
                  '--attr-min': '0',
                  '--attr-max': '50',
                  '--slider-fill-color': '#22d3ee',
                } as CSSProperties
              }
            />
          </div>

          <button
            type="button"
            disabled={!canMix}
            onClick={onToggleLockDrumsPitch}
            className={`flex items-center justify-between rounded-lg border px-2.5 py-1.5 text-[11px] font-semibold transition ${
              lockDrumsPitch
                ? 'border-emerald-400/35 bg-emerald-500/15 text-emerald-200'
                : 'border-white/10 bg-white/5 text-slate-300 hover:bg-white/10'
            }`}
          >
            <span className="inline-flex items-center gap-1.5">
              {lockDrumsPitch ? <Lock className="h-3.5 w-3.5" /> : <Unlock className="h-3.5 w-3.5" />}
              ล็อกเสียงกลองไม่ให้เพี้ยนตามคีย์
            </span>
            <span>{lockDrumsPitch ? 'เปิด' : 'ปิด'}</span>
          </button>
        </div>

        {/* Quick Exit-to-Modal Shortcuts */}
        {(onOpenAddSong || onOpenVoiceStudio || onOpenQr) && (
          <div className="grid grid-cols-3 gap-1.5 pt-1">
            {onOpenAddSong && (
              <button
                type="button"
                onClick={onOpenAddSong}
                className="inline-flex min-h-[40px] items-center justify-center gap-1 rounded-xl border border-white/12 bg-white/6 px-2 py-2 text-[11px] font-semibold text-white transition hover:bg-white/14"
              >
                <Plus className="h-3.5 w-3.5 text-[#ff7a2f]" />
                เพิ่มเพลง
              </button>
            )}
            {onOpenVoiceStudio && (
              <button
                type="button"
                onClick={onOpenVoiceStudio}
                className="inline-flex min-h-[40px] items-center justify-center gap-1 rounded-xl border border-white/12 bg-white/6 px-2 py-2 text-[11px] font-semibold text-fuchsia-200 transition hover:bg-fuchsia-500/20"
              >
                <Sparkles className="h-3.5 w-3.5" />
                โคลนเสียง
              </button>
            )}
            {onOpenQr && (
              <button
                type="button"
                onClick={onOpenQr}
                className="inline-flex min-h-[40px] items-center justify-center gap-1 rounded-xl border border-white/12 bg-white/6 px-2 py-2 text-[11px] font-semibold text-slate-200 transition hover:bg-white/14"
              >
                <QrCode className="h-3.5 w-3.5" />
                QR เพื่อน
              </button>
            )}
          </div>
        )}
      </div>
    </aside>
  );
});

export interface FullscreenSearchControlProps {
  defaultAudioFormat: AudioFormat;
  defaultReplaceExisting: boolean;
  requestedBy: string;
  onSubmitSong: (payload: SongSubmitPayload) => Promise<void>;
}

interface FullscreenSearchOverlayProps extends FullscreenSearchControlProps {
  onClose: () => void;
  onPointerEnter?: () => void;
  onPointerLeave?: () => void;
}

interface FsSearchApiResponse {
  query: string;
  hasMore: boolean;
  youtubeProbe: YouTubeSearchItem | null;
  cached: SlimQueueSong[];
  youtubeResults: YouTubeSearchItem[];
}

interface FsLibraryApiResponse {
  songs: SlimQueueSong[];
  total: number;
  hasMore: boolean;
}

export const FullscreenSearchOverlay = memo(function FullscreenSearchOverlay({
  defaultAudioFormat,
  defaultReplaceExisting,
  requestedBy,
  onSubmitSong,
  onClose,
  onPointerEnter,
  onPointerLeave,
}: FullscreenSearchOverlayProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const suggestAbortRef = useRef<AbortController | null>(null);
  const searchAbortRef = useRef<AbortController | null>(null);

  const [query, setQuery] = useState('');
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const [cachedResults, setCachedResults] = useState<SlimQueueSong[]>([]);
  const [youtubeResults, setYoutubeResults] = useState<YouTubeSearchItem[]>([]);
  const [youtubeProbe, setYoutubeProbe] = useState<YouTubeSearchItem | null>(null);
  const [resultLimit, setResultLimit] = useState(8);
  const [hasMore, setHasMore] = useState(false);
  const [searching, setSearching] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);

  const [librarySongs, setLibrarySongs] = useState<SlimQueueSong[]>([]);
  const [libraryTotal, setLibraryTotal] = useState(0);
  const [libraryHasMore, setLibraryHasMore] = useState(false);
  const [loadingLibrary, setLoadingLibrary] = useState(false);

  const cooldownKeysRef = useRef<Map<string, number>>(new Map());
  const [addedKeys, setAddedKeys] = useState<Record<string, boolean>>({});
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const loadLibrary = useCallback(async (offset = 0, append = false) => {
    setLoadingLibrary(true);
    try {
      const res = await fetch(`/api/songs/library?limit=9&offset=${offset}`);
      if (!res.ok) return;
      const data = (await res.json()) as FsLibraryApiResponse;
      setLibrarySongs((prev) => {
        if (!append) return data.songs || [];
        const seen = new Set(prev.map((s) => s.id));
        const merged = [...prev];
        for (const s of data.songs || []) {
          if (!seen.has(s.id)) merged.push(s);
        }
        return merged;
      });
      setLibraryTotal(data.total || 0);
      setLibraryHasMore(Boolean(data.hasMore));
    } catch {
      // ignore transient network error
    } finally {
      setLoadingLibrary(false);
    }
  }, []);

  useEffect(() => {
    void loadLibrary(0, false);
  }, [loadLibrary]);

  const runSearch = useCallback(async (raw: string, limit = 8, isMore = false) => {
    const q = raw.trim();
    if (q.length < 2) {
      setCachedResults([]);
      setYoutubeResults([]);
      setYoutubeProbe(null);
      setHasMore(false);
      return;
    }

    searchAbortRef.current?.abort();
    const ctrl = new AbortController();
    searchAbortRef.current = ctrl;

    if (isMore) setLoadingMore(true);
    else setSearching(true);
    setError(null);

    try {
      const res = await fetch(`/api/search?q=${encodeURIComponent(q)}&limit=${limit}`, {
        signal: ctrl.signal,
      });
      if (!res.ok) throw new Error('ค้นหาไม่สำเร็จ');
      const data = (await res.json()) as FsSearchApiResponse;
      setCachedResults(data.cached || []);
      setYoutubeResults(data.youtubeResults || []);
      setYoutubeProbe(data.youtubeProbe || null);
      setHasMore(Boolean(data.hasMore));
      setResultLimit(limit);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      setError('ค้นหา YouTube ไม่สำเร็จ กรุณาลองอีกครั้ง');
    } finally {
      if (!ctrl.signal.aborted) {
        setSearching(false);
        setLoadingMore(false);
      }
    }
  }, []);

  // Fast YouTube autocomplete suggestions (~160ms)
  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      setSuggestions([]);
      return;
    }
    const timer = setTimeout(() => {
      suggestAbortRef.current?.abort();
      const ctrl = new AbortController();
      suggestAbortRef.current = ctrl;
      void fetch(`/api/search/suggest?q=${encodeURIComponent(trimmed)}`, { signal: ctrl.signal })
        .then((r) => (r.ok ? r.json() : null))
        .then((data: { suggestions?: string[] } | null) => {
          if (!ctrl.signal.aborted && data?.suggestions) {
            setSuggestions(data.suggestions.slice(0, 5));
          }
        })
        .catch(() => {});
    }, 160);
    return () => clearTimeout(timer);
  }, [query]);

  // Debounced live search (~320ms)
  useEffect(() => {
    const trimmed = query.trim();
    if (trimmed.length < 2) {
      setCachedResults([]);
      setYoutubeResults([]);
      setYoutubeProbe(null);
      setHasMore(false);
      return;
    }
    const timer = setTimeout(() => {
      void runSearch(trimmed, 8, false);
    }, 320);
    return () => clearTimeout(timer);
  }, [query, runSearch]);

  const handleQueue = useCallback(
    async (key: string, payload: SongSubmitPayload) => {
      const now = Date.now();
      const lastTap = cooldownKeysRef.current.get(key) ?? 0;
      if (now - lastTap < 500) return;
      cooldownKeysRef.current.set(key, now);

      setError(null);
      setAddedKeys((prev) => ({ ...prev, [key]: true }));
      try {
        await onSubmitSong(payload);
        setTimeout(() => {
          setAddedKeys((prev) => {
            if (!prev[key]) return prev;
            const next = { ...prev };
            delete next[key];
            return next;
          });
        }, 2200);
      } catch (err) {
        setAddedKeys((prev) => {
          if (!prev[key]) return prev;
          const next = { ...prev };
          delete next[key];
          return next;
        });
        setError(err instanceof Error ? err.message : 'เพิ่มเพลงไม่สำเร็จ');
      }
    },
    [onSubmitSong]
  );

  const trimmed = query.trim();

  return (
    <div
      onClick={onClose}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      aria-label="ค้นหาเพลงในโหมดเต็มจอ"
      className="absolute inset-0 z-40 flex items-start justify-center bg-black/85 px-3 pb-24 pt-10 sm:px-6 [@media(pointer:fine)]:bg-black/70 [@media(pointer:fine)]:backdrop-blur-md"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-full w-full max-w-4xl flex-col overflow-hidden rounded-2xl border border-white/15 bg-[#0c0e17] shadow-2xl"
      >
        {/* Top YouTube Music Search Input */}
        <div className="flex min-h-[52px] items-center gap-2.5 border-b border-white/10 px-4 py-2.5">
          <Search className="h-4 w-4 shrink-0 text-[#ff7a2f]" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && trimmed.length >= 2) {
                e.preventDefault();
                void runSearch(trimmed, 8, false);
              }
            }}
            placeholder="ค้นหาเพลง ศิลปิน หรือวางลิงก์ YouTube (ไม่ต้องออกจากเต็มจอ)..."
            className="w-full bg-transparent text-base text-white placeholder:text-slate-400 focus:outline-none [@media(pointer:fine)]:text-sm"
          />
          {searching && <Loader2 className="h-4 w-4 shrink-0 animate-spin text-slate-400" />}
          {query && (
            <button
              type="button"
              onClick={() => {
                setQuery('');
                inputRef.current?.focus();
              }}
              aria-label="ล้างคำค้นหา"
              className="flex min-h-[40px] min-w-[40px] items-center justify-center rounded-full text-slate-400 hover:bg-white/10 hover:text-white"
            >
              <X className="h-4 w-4" />
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            className="inline-flex min-h-[40px] shrink-0 items-center gap-1 rounded-full border border-white/15 bg-white/8 px-3.5 text-xs font-bold text-white transition hover:bg-white/18 active:scale-[0.98]"
          >
            <X className="h-3.5 w-3.5" />
            ปิด
          </button>
        </div>

        {/* Reserved-Height Autocomplete Suggestion Strip (prevents vertical layout jump mid-tap!) */}
        {trimmed && (
          <div className="flex h-12 shrink-0 items-center gap-1.5 overflow-x-auto border-b border-white/8 bg-white/[0.02] px-4">
            {suggestions.length > 0 ? (
              suggestions.map((sug) => (
                <button
                  key={sug}
                  type="button"
                  onClick={() => {
                    setQuery(sug);
                    void runSearch(sug, 8, false);
                  }}
                  className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border border-white/12 bg-white/6 px-3 text-xs text-slate-200 transition hover:border-[#ff5a1f]/50 hover:bg-white/12 hover:text-white"
                >
                  <Search className="h-3 w-3 text-slate-400" />
                  {sug}
                </button>
              ))
            ) : (
              <span className="text-xs text-slate-500">
                กด Enter เพื่อค้นหา &ldquo;{trimmed}&rdquo;
              </span>
            )}
          </div>
        )}

        {/* Scrollable Results / Ready Library Body */}
        <div className="flex-1 space-y-4 overflow-y-auto p-4">
          {error && (
            <div className="rounded-xl border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
              {error}
            </div>
          )}

          {/* Empty query -> Ready Library Grid */}
          {!trimmed && (
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <span className="inline-flex items-center gap-1.5 text-xs font-bold text-emerald-300">
                  <Library className="h-4 w-4" />
                  คลังเพลงพร้อมร้องทันที ({libraryTotal})
                </span>
              </div>

              {loadingLibrary && librarySongs.length === 0 ? (
                <div className="flex items-center justify-center gap-2 py-10 text-xs text-slate-400">
                  <Loader2 className="h-4 w-4 animate-spin text-[#ff5a1f]" />
                  กำลังโหลดคลังเพลง...
                </div>
              ) : (
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 md:grid-cols-3">
                  {librarySongs.map((song) => {
                    const key = `fs_lib_${song.id}`;
                    const jumpKey = `${key}_next`;
                    const isAdded = Boolean(addedKeys[key]);
                    const isJumped = Boolean(addedKeys[jumpKey]);
                    const sourceUrl = song.youtubeId
                      ? `https://www.youtube.com/watch?v=${song.youtubeId}`
                      : song.canonicalKey;

                    return (
                      <div
                        key={song.id}
                        className="card-deferred group flex flex-col overflow-hidden rounded-xl border border-white/10 bg-white/[0.04]"
                      >
                        <button
                          type="button"
                          onClick={() =>
                            void handleQueue(key, {
                              sourceInput: sourceUrl,
                              title: song.title,
                              artist: song.artist,
                              durationSec: song.durationSec,
                              thumbnailUrl: song.thumbnailUrl,
                              requestedBy,
                              modeOverride: song.isKaraokeDirect ? 'karaoke_direct' : 'stem_ai',
                              audioFormatOverride: song.audioFormat || defaultAudioFormat,
                              replaceExisting: false,
                              playNext: false,
                            })
                          }
                          title="กดที่ปกหรือชื่อเพลงเพื่อเพิ่มเข้าคิวทันที"
                          className="flex flex-1 flex-col text-left transition active:scale-[0.98]"
                        >
                          <div className="relative aspect-video w-full overflow-hidden bg-black">
                            {song.thumbnailUrl ? (
                              /* eslint-disable-next-line @next/next/no-img-element */
                              <img
                                src={song.thumbnailUrl}
                                alt={song.title}
                                loading="lazy"
                                decoding="async"
                                className="h-full w-full object-cover"
                              />
                            ) : (
                              <div className="flex h-full w-full items-center justify-center text-slate-500">
                                <Music2 className="h-6 w-6" />
                              </div>
                            )}
                            <span className="absolute left-2 top-2 rounded-full bg-emerald-500/90 px-2 py-0.5 text-[10px] font-bold text-slate-950">
                              {song.audioFormat.toUpperCase()} พร้อมร้อง
                            </span>
                            {song.durationSec > 0 && (
                              <span className="absolute bottom-1.5 right-1.5 rounded bg-black/80 px-1.5 py-0.5 font-mono-tech text-[10px] text-white">
                                {formatClock(song.durationSec)}
                              </span>
                            )}
                            {isAdded && (
                              <span className="absolute inset-0 flex items-center justify-center bg-black/65 text-xs font-bold text-emerald-300">
                                <Check className="mr-1 h-3.5 w-3.5" />
                                เข้าคิวแล้ว
                              </span>
                            )}
                          </div>
                          <div className="p-2.5 pb-1.5">
                            <p className="truncate text-xs font-bold text-white group-hover:text-emerald-300">
                              {song.title}
                            </p>
                            <p className="truncate text-[11px] text-slate-400">{song.artist}</p>
                          </div>
                        </button>
                        <div className="px-2.5 pb-2.5">
                          <button
                            type="button"
                            onClick={() =>
                              void handleQueue(jumpKey, {
                                sourceInput: sourceUrl,
                                title: song.title,
                                artist: song.artist,
                                durationSec: song.durationSec,
                                thumbnailUrl: song.thumbnailUrl,
                                requestedBy,
                                modeOverride: song.isKaraokeDirect ? 'karaoke_direct' : 'stem_ai',
                                audioFormatOverride: song.audioFormat || defaultAudioFormat,
                                replaceExisting: false,
                                playNext: true,
                              })
                            }
                            className={`inline-flex min-h-[40px] w-full items-center justify-center gap-1 rounded-lg border px-2.5 py-1.5 text-[11px] font-bold transition active:scale-[0.98] ${
                              isJumped
                                ? 'border-emerald-400/40 bg-emerald-500/25 text-emerald-200'
                                : 'border-amber-400/30 bg-amber-500/15 text-amber-200 hover:bg-amber-500 hover:text-slate-950'
                            }`}
                          >
                            {isJumped ? (
                              <Check className="h-3 w-3" />
                            ) : (
                              <CornerDownRight className="h-3 w-3" />
                            )}
                            {isJumped ? 'ลัดคิวแล้ว' : 'ลัดคิว'}
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {libraryHasMore && (
                <div className="flex justify-center">
                  <button
                    type="button"
                    disabled={loadingLibrary}
                    onClick={() => void loadLibrary(librarySongs.length, true)}
                    className="inline-flex items-center gap-1 rounded-full border border-white/15 bg-white/8 px-4 py-1.5 text-xs font-semibold text-white hover:bg-white/15"
                  >
                    <ChevronDown className="h-3.5 w-3.5" />
                    โหลดคลังเพิ่ม
                  </button>
                </div>
              )}
            </div>
          )}

          {/* Direct YouTube URL Probe */}
          {trimmed && youtubeProbe && (
            <div className="flex items-center gap-3 rounded-xl border border-[#ff5a1f]/40 bg-[#ff5a1f]/10 p-3">
              <div className="h-12 w-20 shrink-0 overflow-hidden rounded-lg bg-black">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={youtubeProbe.thumbnailUrl}
                  alt={youtubeProbe.title}
                  className="h-full w-full object-cover"
                />
              </div>
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-bold text-white">{youtubeProbe.title}</p>
                <p className="truncate text-xs text-slate-300">
                  {youtubeProbe.artist || youtubeProbe.channel}
                </p>
              </div>
              <button
                type="button"
                onClick={() =>
                  void handleQueue('fs_probe', {
                    sourceInput: youtubeProbe.sourceUrl,
                    title: youtubeProbe.title,
                    artist: youtubeProbe.artist,
                    durationSec: youtubeProbe.durationSec,
                    thumbnailUrl: youtubeProbe.thumbnailUrl,
                    requestedBy,
                    modeOverride: youtubeProbe.isKaraokeDirect ? 'karaoke_direct' : 'stem_ai',
                    audioFormatOverride: defaultAudioFormat,
                    replaceExisting: defaultReplaceExisting,
                    playNext: false,
                  })
                }
                className="inline-flex min-h-[40px] shrink-0 items-center gap-1 rounded-full bg-[#ff5a1f] px-3.5 py-1.5 text-xs font-bold text-white hover:bg-[#ff6d38] active:scale-[0.98]"
              >
                {addedKeys['fs_probe'] ? (
                  <Check className="h-3.5 w-3.5" />
                ) : (
                  <Plus className="h-3.5 w-3.5" />
                )}
                {addedKeys['fs_probe'] ? 'เข้าคิวแล้ว' : 'เพิ่มลิงก์นี้'}
              </button>
            </div>
          )}

          {/* Cached matches + YouTube search results */}
          {trimmed && (
            <div className="space-y-4">
              {cachedResults.length > 0 && (
                <div className="space-y-2">
                  <span className="text-xs font-bold text-emerald-300">
                    เจอในคลังพร้อมร้อง ({cachedResults.length})
                  </span>
                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                    {cachedResults.map((song) => {
                      const key = `fs_c_${song.id}`;
                      const jumpKey = `${key}_next`;
                      const isAdded = Boolean(addedKeys[key]);
                      const isJumped = Boolean(addedKeys[jumpKey]);
                      const sourceUrl = song.youtubeId
                        ? `https://www.youtube.com/watch?v=${song.youtubeId}`
                        : song.canonicalKey;

                      return (
                        <div
                          key={song.id}
                          className="card-deferred flex items-center gap-2.5 rounded-xl border border-emerald-400/25 bg-emerald-500/[0.07] p-2"
                        >
                          <button
                            type="button"
                            onClick={() =>
                              void handleQueue(key, {
                                sourceInput: sourceUrl,
                                title: song.title,
                                artist: song.artist,
                                durationSec: song.durationSec,
                                thumbnailUrl: song.thumbnailUrl,
                                requestedBy,
                                modeOverride: song.isKaraokeDirect ? 'karaoke_direct' : 'stem_ai',
                                audioFormatOverride: song.audioFormat || defaultAudioFormat,
                                replaceExisting: false,
                                playNext: false,
                              })
                            }
                            className="group flex min-h-[44px] min-w-0 flex-1 items-center gap-2.5 text-left transition active:scale-[0.98]"
                          >
                            <div className="h-11 w-18 shrink-0 overflow-hidden rounded bg-black">
                              {song.thumbnailUrl && (
                                /* eslint-disable-next-line @next/next/no-img-element */
                                <img
                                  src={song.thumbnailUrl}
                                  alt={song.title}
                                  loading="lazy"
                                  decoding="async"
                                  className="h-full w-full object-cover"
                                />
                              )}
                            </div>
                            <div className="min-w-0 flex-1">
                              <p className="truncate text-xs font-bold text-white group-hover:text-emerald-300">
                                {song.title} {isAdded ? '✓' : ''}
                              </p>
                              <p className="truncate text-[11px] text-slate-300">{song.artist}</p>
                            </div>
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              void handleQueue(jumpKey, {
                                sourceInput: sourceUrl,
                                title: song.title,
                                artist: song.artist,
                                durationSec: song.durationSec,
                                thumbnailUrl: song.thumbnailUrl,
                                requestedBy,
                                modeOverride: song.isKaraokeDirect ? 'karaoke_direct' : 'stem_ai',
                                audioFormatOverride: song.audioFormat || defaultAudioFormat,
                                replaceExisting: false,
                                playNext: true,
                              })
                            }
                            className={`inline-flex min-h-[40px] shrink-0 items-center gap-1 rounded-full border px-3 py-1 text-[11px] font-bold transition active:scale-[0.98] ${
                              isJumped
                                ? 'border-emerald-400/40 bg-emerald-500/25 text-emerald-100'
                                : 'border-amber-400/30 bg-amber-500/15 text-amber-200 hover:bg-amber-500 hover:text-slate-950'
                            }`}
                          >
                            {isJumped ? <Check className="h-3 w-3" /> : <CornerDownRight className="h-3 w-3" />}
                            {isJumped ? 'ลัดคิวแล้ว' : 'ลัดคิว'}
                          </button>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              <div className="space-y-2.5">
                <div className="flex items-center gap-1.5 text-xs font-bold text-slate-300">
                  <Youtube className="h-4 w-4 text-rose-400" />
                  ผลลัพธ์ YouTube ({youtubeResults.length})
                </div>

                {searching && youtubeResults.length === 0 ? (
                  <div className="flex items-center justify-center gap-2 py-10 text-xs text-slate-400">
                    <Loader2 className="h-4 w-4 animate-spin text-[#ff5a1f]" />
                    กำลังค้นหา “{trimmed}”...
                  </div>
                ) : youtubeResults.length === 0 && !youtubeProbe ? (
                  <p className="py-8 text-center text-xs text-slate-400">
                    ไม่พบคลิป YouTube ที่ตรงกับ &ldquo;{trimmed}&rdquo;
                  </p>
                ) : (
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 md:grid-cols-3">
                    {youtubeResults.map((yt) => {
                      const key = `fs_yt_${yt.youtubeId}`;
                      const jumpKey = `${key}_next`;
                      const isAdded = Boolean(addedKeys[key]);
                      const isJumped = Boolean(addedKeys[jumpKey]);
                      const isReadyCached = yt.cachedSong?.status === 'ready';

                      return (
                        <div
                          key={yt.youtubeId}
                          className="card-deferred group flex flex-col overflow-hidden rounded-xl border border-white/10 bg-white/[0.04]"
                        >
                          <button
                            type="button"
                            onClick={() =>
                              void handleQueue(key, {
                                sourceInput: yt.sourceUrl,
                                title: yt.title,
                                artist: yt.artist,
                                durationSec: yt.durationSec,
                                thumbnailUrl: yt.thumbnailUrl,
                                requestedBy,
                                modeOverride: yt.isKaraokeDirect ? 'karaoke_direct' : 'stem_ai',
                                audioFormatOverride: defaultAudioFormat,
                                replaceExisting: defaultReplaceExisting,
                                playNext: false,
                              })
                            }
                            title="กดที่ปกหรือชื่อเพลงเพื่อเพิ่มเข้าคิวทันที"
                            className="flex flex-1 flex-col text-left transition active:scale-[0.98]"
                          >
                            <div className="relative aspect-video w-full overflow-hidden bg-black">
                              {/* eslint-disable-next-line @next/next/no-img-element */}
                              <img
                                src={yt.thumbnailUrl}
                                alt={yt.title}
                                loading="lazy"
                                decoding="async"
                                className="h-full w-full object-cover"
                              />
                              {isReadyCached && (
                                <span className="absolute left-2 top-2 rounded-full bg-emerald-500/90 px-2 py-0.5 text-[10px] font-bold text-slate-950">
                                  พร้อมร้องทันที
                                </span>
                              )}
                              {yt.durationText && (
                                <span className="absolute bottom-1.5 right-1.5 rounded bg-black/80 px-1.5 py-0.5 font-mono-tech text-[10px] text-white">
                                  {yt.durationText}
                                </span>
                              )}
                              {isAdded && (
                                <span className="absolute inset-0 flex items-center justify-center bg-black/65 text-xs font-bold text-emerald-300">
                                  <Check className="mr-1 h-3.5 w-3.5" />
                                  เข้าคิวแล้ว
                                </span>
                              )}
                            </div>
                            <div className="p-2.5 pb-1.5">
                              <p className="line-clamp-2 text-xs font-bold leading-snug text-white group-hover:text-[#ff8c52]">
                                {yt.title}
                              </p>
                              <p className="mt-0.5 truncate text-[11px] text-slate-400">
                                {yt.artist || yt.channel}
                              </p>
                            </div>
                          </button>
                          <div className="px-2.5 pb-2.5">
                            <button
                              type="button"
                              onClick={() =>
                                void handleQueue(jumpKey, {
                                  sourceInput: yt.sourceUrl,
                                  title: yt.title,
                                  artist: yt.artist,
                                  durationSec: yt.durationSec,
                                  thumbnailUrl: yt.thumbnailUrl,
                                  requestedBy,
                                  modeOverride: yt.isKaraokeDirect ? 'karaoke_direct' : 'stem_ai',
                                  audioFormatOverride: defaultAudioFormat,
                                  replaceExisting: defaultReplaceExisting,
                                  playNext: true,
                                })
                              }
                              className={`inline-flex min-h-[40px] w-full items-center justify-center gap-1 rounded-lg border px-2.5 py-1.5 text-[11px] font-bold transition active:scale-[0.98] ${
                                isJumped
                                  ? 'border-emerald-400/40 bg-emerald-500/25 text-emerald-200'
                                  : 'border-amber-400/30 bg-amber-500/15 text-amber-200 hover:bg-amber-500 hover:text-slate-950'
                              }`}
                            >
                              {isJumped ? (
                                <Check className="h-3 w-3" />
                              ) : (
                                <CornerDownRight className="h-3 w-3" />
                              )}
                              {isJumped ? 'ลัดคิวแล้ว' : 'ลัดคิว'}
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}

                {hasMore && (
                  <div className="flex justify-center">
                    <button
                      type="button"
                      disabled={loadingMore}
                      onClick={() => void runSearch(trimmed, Math.min(24, resultLimit + 8), true)}
                      className="inline-flex items-center gap-1 rounded-full border border-white/15 bg-white/8 px-4 py-1.5 text-xs font-semibold text-white hover:bg-white/15"
                    >
                      {loadingMore ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <ChevronDown className="h-3.5 w-3.5" />
                      )}
                      โหลดคลิปเพิ่ม
                    </button>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Slim Footer */}
        <div className="flex items-center justify-between border-t border-white/10 bg-white/[0.02] px-4 py-2 text-[11px] text-slate-400">
          <span>
            ผู้ขอ: <strong className="text-slate-200">{requestedBy}</strong> • ฟอร์แมต:{' '}
            <strong className="uppercase text-slate-200">{defaultAudioFormat}</strong>
          </span>
          <span className="hidden sm:inline">
            เพลงยังเล่นต่อในเต็มจอไม่สะดุด • คลิกพื้นที่ว่างเพื่อปิด
          </span>
        </div>
      </div>
    </div>
  );
});
