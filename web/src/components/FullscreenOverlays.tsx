'use client';

import type { CSSProperties } from 'react';
import {
  AudioLines,
  ChevronDown,
  ListVideo,
  Loader2,
  Lock,
  Music2,
  Play,
  Plus,
  QrCode,
  RotateCcw,
  Sparkles,
  Unlock,
  X,
} from 'lucide-react';
import {
  getVoiceCoverKey,
  getVoiceCoverLabel,
  type MixerChannelName,
  type MixerFlags,
  type MixerLevels,
  type QueueItem,
  type SongStatus,
  type VoiceCoverFile,
} from '@/lib/types';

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

export function FullscreenUpNextShelf({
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
      className="absolute inset-x-3 bottom-[84px] z-30 mx-auto max-w-[1440px] rounded-2xl border border-white/14 bg-[#0b0d14]/90 p-3.5 shadow-2xl backdrop-blur-xl sm:inset-x-5"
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
              className="inline-flex items-center gap-1 rounded-full border border-white/15 bg-white/8 px-3 py-1 text-xs font-semibold text-white transition hover:bg-white/16"
            >
              <Plus className="h-3.5 w-3.5" />
              เพิ่มเพลง
            </button>
          )}
          <button
            type="button"
            onClick={onHide}
            aria-label="ซ่อนแถบเพลงถัดไป"
            className="inline-flex items-center gap-1 rounded-full border border-white/12 bg-white/6 px-2.5 py-1 text-xs font-semibold text-slate-300 transition hover:bg-white/14 hover:text-white"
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
                className="group flex flex-col overflow-hidden rounded-xl border border-white/10 bg-white/[0.04] text-left transition hover:border-[#ff5a1f]/60 hover:bg-white/[0.09] focus-visible:outline-2 focus-visible:outline-[#ff5a1f]"
              >
                <div className="relative aspect-video w-full overflow-hidden bg-black/60">
                  {item.song.thumbnailUrl ? (
                    /* eslint-disable-next-line @next/next/no-img-element */
                    <img
                      src={item.song.thumbnailUrl}
                      alt={item.song.title}
                      className="h-full w-full object-cover transition duration-300 group-hover:scale-105"
                    />
                  ) : (
                    <div className="flex h-full w-full items-center justify-center text-slate-500">
                      <Music2 className="h-6 w-6" />
                    </div>
                  )}

                  {/* Rank Badge */}
                  <span className="absolute left-1.5 top-1.5 rounded bg-black/75 px-1.5 py-0.5 font-mono-tech text-[10px] font-bold text-white backdrop-blur-xs">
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
}

export interface FullscreenMixerControlProps {
  levels: MixerLevels;
  muted: MixerFlags;
  solo: MixerFlags;
  pitchSemitones: number;
  lockDrumsPitch: boolean;
  hasAiVocalLoaded: boolean;
  songStatus: SongStatus | null;
  isDispatchingAi?: boolean;
  voiceCovers: VoiceCoverFile[];
  activeVoiceId: string | null;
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
    sub: 'เสียงนักร้องต้นฉบับ',
    color: '#ff7a2f',
    textClass: 'text-orange-300',
  },
  {
    key: 'ai_vocals',
    label: 'AI VOCALS',
    sub: 'เสียงโคลน (แทร็ก 5)',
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

export function FullscreenMixerDrawer({
  levels,
  muted,
  solo,
  pitchSemitones,
  tempoRate,
  lockDrumsPitch,
  engineLoaded,
  hasAiVocalLoaded,
  disabled,
  songStatus,
  isDispatchingAi = false,
  voiceCovers,
  activeVoiceId,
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
      className="absolute bottom-[84px] right-3 z-30 flex max-h-[calc(100vh-116px)] w-[min(94vw,420px)] flex-col overflow-hidden rounded-2xl border border-white/15 bg-[#0c0f18]/92 shadow-2xl backdrop-blur-xl sm:right-5"
    >
      {/* Header */}
      <div className="flex items-center justify-between gap-2 border-b border-white/10 px-4 py-3">
        <div className="flex items-center gap-2">
          <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-[#ff5a1f]/20 text-[#ff7a2f]">
            <AudioLines className="h-4 w-4" />
          </span>
          <div>
            <p className="text-xs font-bold text-white">สตูดิโอมิกเซอร์ (4+1 CH)</p>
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
            className="inline-flex items-center gap-1 rounded-lg border border-white/12 bg-white/6 px-2.5 py-1 text-[11px] font-semibold text-slate-200 transition hover:bg-white/14 disabled:opacity-35"
          >
            <RotateCcw className="h-3 w-3" />
            รีเซ็ต
          </button>
          <button
            type="button"
            onClick={onClose}
            aria-label="ปิดมิกเซอร์"
            className="rounded-lg p-1.5 text-slate-400 transition hover:bg-white/10 hover:text-white"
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
            {isDispatchingAi ? 'กำลังส่งคิวแยกเสียง AI...' : 'สั่ง AI แยกเสียง 4 แทร็กเพลงนี้'}
          </button>
        )}

        {/* 5-Channel Faders */}
        <div className="space-y-2.5">
          {CHANNEL_META.map((ch) => {
            const isAi = ch.key === 'ai_vocals';
            const channelDisabled = !canMix || (isAi && !hasAiVocalLoaded);
            const val = levels[ch.key] ?? 0;
            const isMuted = muted[ch.key] ?? false;
            const isSolo = solo[ch.key] ?? false;

            const sliderStyle = {
              '--control-value': String(val),
              '--attr-min': '0',
              '--attr-max': '100',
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
                      {isAi && !hasAiVocalLoaded ? 'ยังไม่โหลดเวอร์ชันเสียง' : ch.sub}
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
                      className={`h-6 w-6 rounded text-[10px] font-bold transition ${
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
                      className={`h-6 w-6 rounded text-[10px] font-bold transition ${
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
                  max={100}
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
                  return (
                    <button
                      key={covKey}
                      type="button"
                      disabled={!canMix || isSwappingVoice}
                      onClick={() => onSelectVoice(active ? null : covKey)}
                      className={`rounded-full px-2.5 py-1 text-[11px] font-semibold transition ${
                        active
                          ? 'bg-fuchsia-500 text-white shadow'
                          : 'border border-white/12 bg-white/6 text-slate-200 hover:bg-white/14'
                      }`}
                    >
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
                className="inline-flex items-center justify-center gap-1 rounded-xl border border-white/12 bg-white/6 px-2 py-2 text-[11px] font-semibold text-white transition hover:bg-white/14"
              >
                <Plus className="h-3.5 w-3.5 text-[#ff7a2f]" />
                เพิ่มเพลง
              </button>
            )}
            {onOpenVoiceStudio && (
              <button
                type="button"
                onClick={onOpenVoiceStudio}
                className="inline-flex items-center justify-center gap-1 rounded-xl border border-white/12 bg-white/6 px-2 py-2 text-[11px] font-semibold text-fuchsia-200 transition hover:bg-fuchsia-500/20"
              >
                <Sparkles className="h-3.5 w-3.5" />
                โคลนเสียง
              </button>
            )}
            {onOpenQr && (
              <button
                type="button"
                onClick={onOpenQr}
                className="inline-flex items-center justify-center gap-1 rounded-xl border border-white/12 bg-white/6 px-2 py-2 text-[11px] font-semibold text-slate-200 transition hover:bg-white/14"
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
}
