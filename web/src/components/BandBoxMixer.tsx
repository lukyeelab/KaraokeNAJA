'use client';

import { memo, useEffect, useRef, type CSSProperties } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Cpu,
  Disc3,
  Download,
  Drum,
  Guitar,
  Loader2,
  Mic2,
  RotateCcw,
  Sliders,
  Sparkles,
  Users,
  Volume2,
  Zap,
} from 'lucide-react';
import {
  AUDIO_FORMAT_META,
  MIXER_CHANNELS,
  getVoiceCoverKey,
  getVoiceCoverLabel,
  type AudioFormat,
  type MixerChannelName,
  type MixerFlags,
  type MixerLevels,
  type SongStatus,
  type StemName,
  type VoiceCoverFile,
} from '@/lib/types';
import type { PlaybackClockStore } from '@/lib/audio/playback-clock-store';

interface BandBoxMixerProps {
  levels: MixerLevels;
  muted: MixerFlags;
  solo: MixerFlags;
  clockStore: PlaybackClockStore;
  visible?: boolean;
  masterVolume: number;
  pitchSemitones: number;
  tempoRate: number;
  lockDrumsPitch: boolean;
  audioFormat: AudioFormat;
  engineBackend: string;
  engineLoaded: boolean;
  hasBackingVocalLoaded?: boolean;
  hasAiVocalLoaded?: boolean;
  audioUnlockNeeded?: boolean;
  songStatus?: SongStatus | null;
  songErrorMessage?: string | null;
  driveUploadWarning?: string | null;
  isLoadingStems?: boolean;
  isDispatchingAi?: boolean;
  hasActiveSong?: boolean;
  workerOnline?: boolean | null;
  workerCurrentTask?: string | null;
  disabled?: boolean;
  onLevelChange: (channel: MixerChannelName, value: number) => void;
  onToggleMute: (channel: MixerChannelName) => void;
  onToggleSolo: (channel: MixerChannelName) => void;
  onMasterVolumeChange: (value: number) => void;
  onPitchChange: (semitones: number) => void;
  onTempoChange: (rate: number) => void;
  onToggleLockDrumsPitch: () => void;
  onResetAll: () => void;
  onOpenSettings: () => void;
  onTriggerAiSeparation?: () => void;
  onUnlockAudio?: () => void;
  voiceCovers?: VoiceCoverFile[];
  activeVoiceId?: string | null;
  loadingVoiceId?: string | null;
  convertingVoiceLabel?: string | null;
  isSwappingVoice?: boolean;
  onSelectVoice?: (voiceId: string | null) => void;
  onApplyVocalBlend?: (preset: 'solo_ai' | 'duet' | 'orig_only') => void;
  onOpenVoiceStudio?: () => void;
  onExportFullCover?: (voiceId: string, outFormat: 'mp3' | 'flac') => void;
  localhostUpgradeUrl?: string | null;
}

type StripStemKey = StemName | 'backing_vocals';

const STEM_UI: Record<
  StripStemKey,
  { label: string; thai: string; color: string; icon: typeof Mic2 }
> = {
  vocals: { label: 'VOCALS', thai: 'เสียงนักร้องหลัก', color: '#ff7a2f', icon: Mic2 },
  backing_vocals: { label: 'BACKING', thai: 'เสียงคอรัส/ประสาน', color: '#a78bfa', icon: Users },
  guitar: { label: 'GUITAR', thai: 'กีตาร์', color: '#22d3ee', icon: Guitar },
  drums: { label: 'DRUMS', thai: 'กลอง', color: '#fb7185', icon: Drum },
  others: { label: 'OTHERS', thai: 'เบส/คีย์บอร์ด/อื่นๆ', color: '#34d399', icon: Disc3 },
};

function sliderStyle(value: number, min: number, max: number, color: string): CSSProperties {
  return {
    '--control-value': String(value),
    '--attr-min': String(min),
    '--attr-max': String(max),
    '--slider-fill-color': color,
  } as CSSProperties;
}

function formatEngineBadge(engineBackend: string): { label: string; cls: string } {
  switch (engineBackend) {
    case 'web-audio-native':
      return {
        label: 'Native Zero-WASM',
        cls: 'bg-emerald-500/15 text-emerald-300 ring-1 ring-emerald-400/30',
      };
    case 'signalsmith-stretch':
      return {
        label: 'Signalsmith Stretch',
        cls: 'bg-cyan-500/15 text-cyan-200 ring-1 ring-cyan-400/30',
      };
    case 'web-audio-fallback':
      return {
        label: 'Web Audio Fallback',
        cls: 'bg-amber-500/15 text-amber-200 ring-1 ring-amber-400/30',
      };
    default:
      return {
        label: engineBackend || 'idle',
        cls: 'bg-white/8 text-slate-300',
      };
  }
}

interface StemVuMeterProps {
  channel: MixerChannelName;
  clockStore: PlaybackClockStore;
  active: boolean;
  color: string;
  className?: string;
}

const StemVuMeter = memo(function StemVuMeter({
  channel,
  clockStore,
  active,
  color,
  className = 'mb-2 h-1.5 w-full overflow-hidden rounded-full bg-black/50',
}: StemVuMeterProps) {
  const barRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = barRef.current;
    if (!active) {
      if (el) el.style.transform = 'scaleX(0)';
      return;
    }

    const applyLevel = (rawPct: number) => {
      const node = barRef.current;
      if (!node) return;
      const ratio = Math.max(0, Math.min(1, (rawPct || 0) / 100));
      node.style.transform = `scaleX(${ratio.toFixed(3)})`;
    };

    applyLevel(clockStore.getSnapshot().meters[channel] ?? 0);
    return clockStore.subscribeMeters((meters) => {
      applyLevel(meters[channel] ?? 0);
    });
  }, [active, channel, clockStore]);

  return (
    <div className={className}>
      <div
        ref={barRef}
        className="h-full w-full origin-left rounded-full will-change-transform"
        style={{
          transform: 'scaleX(0)',
          backgroundColor: color,
        }}
      />
    </div>
  );
});

export const BandBoxMixer = memo(function BandBoxMixer({
  levels,
  muted,
  solo,
  clockStore,
  visible = true,
  masterVolume,
  pitchSemitones,
  tempoRate,
  lockDrumsPitch,
  audioFormat,
  engineBackend,
  engineLoaded,
  hasBackingVocalLoaded = false,
  hasAiVocalLoaded = false,
  audioUnlockNeeded,
  songStatus,
  songErrorMessage,
  driveUploadWarning,
  isLoadingStems,
  isDispatchingAi,
  hasActiveSong,
  workerOnline,
  workerCurrentTask,
  disabled,
  onLevelChange,
  onToggleMute,
  onToggleSolo,
  onMasterVolumeChange,
  onPitchChange,
  onTempoChange,
  onToggleLockDrumsPitch,
  onResetAll,
  onOpenSettings,
  onTriggerAiSeparation,
  onUnlockAudio,
  voiceCovers = [],
  activeVoiceId = null,
  loadingVoiceId = null,
  convertingVoiceLabel = null,
  isSwappingVoice = false,
  onSelectVoice,
  onApplyVocalBlend,
  onOpenVoiceStudio,
  onExportFullCover,
  localhostUpgradeUrl,
}: BandBoxMixerProps) {
  const anySolo = MIXER_CHANNELS.some((ch) => {
    if (ch === 'ai_vocals') return hasAiVocalLoaded && solo[ch];
    if (ch === 'backing_vocals') return hasBackingVocalLoaded && solo[ch];
    return solo[ch];
  });
  const allConsoleStems: StripStemKey[] = [
    'vocals',
    'backing_vocals',
    'guitar',
    'drums',
    'others',
  ];
  const formatMeta = AUDIO_FORMAT_META[audioFormat];
  const stemsDisabled = Boolean(disabled || !engineLoaded);
  const aiTrackDisabled = Boolean(stemsDisabled || !hasAiVocalLoaded);
  const aiDimmed = muted.ai_vocals || (anySolo && !solo.ai_vocals);
  const engineBadge = formatEngineBadge(engineBackend);
  const isProcessing =
    songStatus === 'processing_lane1' || songStatus === 'processing_lane2' || Boolean(isDispatchingAi);

  return (
    <section
      aria-label="JBL BandBox Trio Stem AI Mixer"
      className="rounded-2xl border border-white/10 bg-[#12141c] p-4 md:p-5"
    >
      {/* Hardware Console Header */}
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3 border-b border-white/10 pb-3">
        <div className="flex items-center gap-2.5">
          <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-[#ff5a1f]/20 text-[#ff7a2f] ring-1 ring-[#ff5a1f]/40">
            <Sliders className="h-5 w-5" />
          </div>
          <div>
            <h2 className="font-display text-base font-bold tracking-wide text-white">
              STEM AI CONSOLE <span className="text-[#ff7a2f]">5+1 CH</span>
            </h2>
            <p className="flex flex-wrap items-center gap-1.5 text-xs text-slate-400">
              <span>ปรับอิสระ 0–100% + แทร็กเสียงโคลน AI ร้องคู่ศิลปิน • Engine:</span>
              <span className={`rounded px-1.5 py-0.5 font-mono-tech text-[11px] font-semibold ${engineBadge.cls}`}>
                {engineBadge.label}
              </span>
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onOpenSettings}
            className="rounded-lg border border-amber-400/30 bg-amber-500/10 px-2.5 py-1.5 font-mono-tech text-xs font-semibold text-amber-300 transition hover:bg-amber-500/20"
            title="คลิกเพื่อเปลี่ยนรูปแบบไฟล์เสียง (FLAC / Opus / WAV)"
          >
            FORMAT: {formatMeta.badge}
          </button>
          <button
            type="button"
            onClick={onResetAll}
            disabled={stemsDisabled}
            className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-white/5 px-3 py-1.5 text-xs font-medium text-slate-200 transition hover:bg-white/10 disabled:opacity-40"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            รีเซ็ต
          </button>
        </div>
      </div>

      {/* Live Engine / AI Separation Status Banner */}
      <div className="mb-4">
        {disabled ? (
          <div className="flex items-center gap-2 rounded-xl border border-emerald-400/30 bg-emerald-500/10 px-3.5 py-2.5 text-xs text-emerald-200">
            <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
            <span>
              โหมด <strong>Karaoke Direct</strong> (คลิปนี้เป็นคาราโอเกะอยู่แล้ว — ข้ามการแยกเสียง 5 แทร็ก)
            </span>
          </div>
        ) : audioUnlockNeeded && engineLoaded ? (
          <button
            type="button"
            onClick={onUnlockAudio}
            className="flex w-full animate-pulse items-center justify-center gap-2 rounded-xl border border-[#ff5a1f]/60 bg-[#ff5a1f]/20 px-4 py-3 text-sm font-bold text-amber-100 shadow-lg hover:bg-[#ff5a1f]/30"
          >
            <Zap className="h-4 w-4 text-[#ff8c3a]" />
            แยกเสียงเสร็จแล้ว! กดเพื่อเปิดเสียง 5 แทร็กและเริ่มปรับเสียง
          </button>
        ) : engineLoaded ? (
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-400/30 bg-emerald-500/10 px-3.5 py-2 text-xs text-emerald-200">
              <span className="inline-flex items-center gap-2 font-semibold">
                <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
                {hasBackingVocalLoaded
                  ? '5-CH STEM AI พร้อมใช้งาน — ปรับเสียงร้องหลัก / คอรัส (Backing) / Guitar / Drums / Others ได้ทันที!'
                  : 'STEM AI พร้อมใช้งาน — ปรับเสียง Vocals / Guitar / Drums / Others ได้ทันที (เพลงนี้ไม่มีแทร็กคอรัสแยก)'}
              </span>
              {engineBackend === 'web-audio-fallback' &&
                (localhostUpgradeUrl ? (
                  <a
                    href={localhostUpgradeUrl}
                    className="rounded-lg bg-amber-400/20 px-2.5 py-1 text-[11px] font-bold text-amber-200 underline hover:bg-amber-400/30"
                  >
                    สลับไป localhost เพื่อปรับคีย์แยกความเร็ว &amp; อัดไมค์ →
                  </a>
                ) : (
                  <span className="text-[11px] text-amber-200/90">
                    โหมด WebAudio (เปิดผ่าน localhost หรือ HTTPS เพื่อปรับคีย์แยกความเร็ว)
                  </span>
                ))}
            </div>
            {driveUploadWarning && (
              <div className="flex items-center gap-2 rounded-xl border border-amber-400/30 bg-amber-500/10 px-3.5 py-2 text-[11px] text-amber-200">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-400" />
                <span className="truncate">
                  แยก 5 แทร็กเล่นได้แล้ว (เก็บในคอมบ้าน) — ยังอัปขึ้น Google Drive ไม่ได้: {driveUploadWarning}
                </span>
              </div>
            )}
          </div>
        ) : isLoadingStems ? (
          <div className="flex items-center gap-2.5 rounded-xl border border-cyan-400/35 bg-cyan-500/10 px-3.5 py-2.5 text-xs text-cyan-200">
            <Loader2 className="h-4 w-4 shrink-0 animate-spin text-cyan-300" />
            <span>กำลังโหลดไฟล์ 5 แทร็ก ({formatMeta.badge}) เข้าเครื่อง...</span>
          </div>
        ) : isProcessing ? (
          <div className="flex items-center gap-2.5 rounded-xl border border-amber-400/35 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-200">
            <Loader2 className="h-4 w-4 shrink-0 animate-spin text-amber-300" />
            <span>
              กำลังแยกเสียง 5 แทร็ก (รวมคอรัส ~35–60 วินาที)... เสร็จแล้วจะสลับมาปรับเสียงได้ทันที!
            </span>
          </div>
        ) : hasActiveSong ? (
          <div
            className={`flex flex-wrap items-center justify-between gap-2.5 rounded-xl border px-3.5 py-2.5 text-xs ${
              workerOnline === false
                ? 'border-rose-400/35 bg-rose-500/10 text-rose-100'
                : 'border-amber-400/30 bg-amber-500/10 text-amber-100'
            }`}
          >
            <div className="flex min-w-0 flex-1 items-start gap-2">
              <Cpu
                className={`mt-0.5 h-4 w-4 shrink-0 ${
                  workerOnline === false ? 'text-rose-300' : 'text-amber-300'
                }`}
              />
              <div className="min-w-0">
                <p className="font-semibold">
                  {workerOnline === false
                    ? 'AI แยกเสียงบนคอมที่บ้านกำลัง OFFLINE — เปิดแอป BandBox AI Studio บนคอมเพื่อเริ่มแยก 5 แทร็ก'
                    : 'ตอนนี้กำลังเล่นเสียงจาก YouTube ปกติ จึงยังปรับแยกชิ้นไม่ได้ (รอแยก 5 แทร็กก่อน)'}
                </p>
                {workerOnline === true && workerCurrentTask && (
                  <p className="mt-0.5 truncate text-[11px] text-amber-200/90">
                    งานที่คอมบ้านกำลังทำอยู่: {workerCurrentTask}
                  </p>
                )}
                {songErrorMessage && (
                  <p className="mt-0.5 truncate text-[11px] text-rose-300">
                    สาเหตุล่าสุด: {songErrorMessage}
                  </p>
                )}
              </div>
            </div>
            {onTriggerAiSeparation && (
              <button
                type="button"
                onClick={onTriggerAiSeparation}
                className="inline-flex shrink-0 items-center gap-1.5 rounded-xl bg-[#ff5a1f] px-3.5 py-2 text-xs font-bold text-white transition hover:bg-[#ff6d38]"
              >
                <Zap className="h-3.5 w-3.5" />
                {workerOnline === false
                  ? 'ฝากคิวไว้แยกเมื่อเปิดคอม'
                  : 'แยก 5 แทร็กตอนนี้'}
              </button>
            )}
          </div>
        ) : (
          <div className="rounded-xl border border-white/10 bg-white/5 px-3.5 py-2 text-xs text-slate-400">
            เพิ่มเพลงจากคิวด้านขวา ระบบจะแยกเสียง 5 แทร็ก (ร้องหลัก / คอรัส / กีตาร์ / กลอง / อื่นๆ) ให้อัตโนมัติ
          </div>
        )}
      </div>

      {/* 5 Stem Channel Strips (VOCALS / BACKING / GUITAR / DRUMS / OTHERS) */}
      <div
        className={`grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-5 ${
          stemsDisabled ? 'opacity-55' : ''
        }`}
      >
        {allConsoleStems.map((stem) => {
          const ui = STEM_UI[stem];
          const Icon = ui.icon;
          const isMissingBacking = stem === 'backing_vocals' && !hasBackingVocalLoaded;
          const stripDisabled = stemsDisabled || isMissingBacking;
          const level = levels[stem];
          const isMuted = muted[stem];
          const isSolo = solo[stem];
          const dimmed = isMissingBacking || isMuted || (anySolo && !isSolo);

          return (
            <div
              key={stem}
              className={`rounded-xl border p-3.5 transition ${
                dimmed
                  ? 'border-white/6 bg-[#0d0f15] opacity-65'
                  : 'border-white/8 bg-[#181b25]'
              }`}
            >
              <div className="mb-2 flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                  <span
                    className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg"
                    style={{
                      backgroundColor: `${ui.color}22`,
                      color: ui.color,
                    }}
                  >
                    <Icon className="h-4 w-4" />
                  </span>
                  <div className="min-w-0">
                    <div className="font-display text-xs font-bold tracking-wider text-white">
                      {ui.label}
                    </div>
                    <div className="truncate text-xs text-slate-400">
                      {engineLoaded && isMissingBacking ? 'ไม่มีคอรัสแยกในเพลงนี้' : ui.thai}
                    </div>
                  </div>
                </div>
                <span
                  className="shrink-0 font-mono-tech text-lg font-bold tabular-nums"
                  style={{ color: dimmed ? '#64748b' : ui.color }}
                >
                  {engineLoaded && isMissingBacking ? '—' : `${level}%`}
                </span>
              </div>

              {/* Live GPU-accelerated LED VU Bar (Zero React re-renders!) */}
              <StemVuMeter
                channel={stem}
                clockStore={clockStore}
                active={visible && !stripDisabled && !dimmed}
                color={ui.color}
              />

              {/* Native Range Slider (0-100%) */}
              <label className="sr-only" htmlFor={`stem-slider-${stem}`}>
                {ui.label} ({ui.thai})
              </label>
              <input
                id={`stem-slider-${stem}`}
                type="range"
                min={0}
                max={100}
                step={1}
                value={level}
                disabled={stripDisabled}
                aria-valuetext={`${level}%`}
                onChange={(e) => onLevelChange(stem, Number(e.target.value))}
                className="studio-slider"
                style={sliderStyle(level, 0, 100, ui.color)}
              />

              {/* Quick Presets + Mute / Solo */}
              <div className="mt-2 flex items-center justify-between gap-1.5">
                <div className="flex gap-1">
                  <button
                    type="button"
                    disabled={stripDisabled}
                    onClick={() => onLevelChange(stem, 0)}
                    className="rounded bg-white/5 px-1.5 py-1 font-mono-tech text-[10px] text-slate-300 hover:bg-white/10 disabled:opacity-40"
                  >
                    0%
                  </button>
                  <button
                    type="button"
                    disabled={stripDisabled}
                    onClick={() => onLevelChange(stem, 50)}
                    className="rounded bg-white/5 px-1.5 py-1 font-mono-tech text-[10px] text-slate-300 hover:bg-white/10 disabled:opacity-40"
                  >
                    50%
                  </button>
                  <button
                    type="button"
                    disabled={stripDisabled}
                    onClick={() => onLevelChange(stem, 100)}
                    className="rounded bg-white/5 px-1.5 py-1 font-mono-tech text-[10px] text-slate-300 hover:bg-white/10 disabled:opacity-40"
                  >
                    100%
                  </button>
                </div>

                <div className="flex gap-1">
                  <button
                    type="button"
                    disabled={stripDisabled}
                    onClick={() => onToggleMute(stem)}
                    className={`rounded px-2 py-1 font-mono-tech text-xs font-bold transition disabled:opacity-40 ${
                      isMuted
                        ? 'bg-rose-500 text-white'
                        : 'bg-white/8 text-slate-300 hover:bg-white/15'
                    }`}
                  >
                    M
                  </button>
                  <button
                    type="button"
                    disabled={stripDisabled}
                    onClick={() => onToggleSolo(stem)}
                    className={`rounded px-2 py-1 font-mono-tech text-xs font-bold transition disabled:opacity-40 ${
                      isSolo
                        ? 'bg-amber-400 text-slate-950'
                        : 'bg-white/8 text-slate-300 hover:bg-white/15'
                    }`}
                  >
                    S
                  </button>
                </div>
              </div>
            </div>
          );
        })}
      </div>

      {/* Track 6: Independent AI Cloned Vocals Channel Strip (Play simultaneously with Original Artist!) */}
      {engineLoaded && !disabled && (
        <div
          className={`mt-3 rounded-xl border p-3.5 transition ${
            hasAiVocalLoaded
              ? aiDimmed
                ? 'border-fuchsia-400/20 bg-[#14121d] opacity-75'
                : 'border-fuchsia-400/35 bg-[#1b1526]'
              : 'border-white/10 bg-[#151822]'
          }`}
        >
          {/* Top Row: Track 5 Title + Version Switcher + Clone CTA */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2.5">
              <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-fuchsia-500/20 text-fuchsia-300">
                <Sparkles className="h-4 w-4" />
              </span>
              <div>
                <div className="flex items-center gap-2">
                  <span className="font-display text-xs font-bold tracking-wider text-white">
                    AI VOCALS
                  </span>
                  <span className="rounded bg-fuchsia-500/20 px-1.5 py-0.5 font-mono-tech text-xs font-semibold text-fuchsia-200">
                    TRACK 6
                  </span>
                </div>
                <p className="text-xs text-slate-400">
                  แทร็กเสียงโคลน AI (เปิดพร้อมเสียงศิลปินต้นฉบับ หรือร้องเดี่ยวได้อิสระ)
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                disabled={isSwappingVoice}
                onClick={() => onSelectVoice?.(null)}
                className={`rounded-lg px-2.5 py-1 text-xs font-semibold transition ${
                  activeVoiceId === null
                    ? 'bg-white/15 text-white'
                    : 'bg-white/6 text-slate-300 hover:bg-white/12'
                }`}
              >
                ปิดแทร็ก AI
              </button>

              {voiceCovers.map((cov) => {
                const coverKey = getVoiceCoverKey(cov);
                const label = getVoiceCoverLabel(cov);
                const isActive = activeVoiceId === coverKey;
                const isLoadingThis = loadingVoiceId === coverKey;
                return (
                  <button
                    key={coverKey}
                    type="button"
                    disabled={isSwappingVoice && !isLoadingThis}
                    onClick={() => onSelectVoice?.(coverKey)}
                    title={`${label}${typeof cov.indexRate === 'number' ? ` • Index ${cov.indexRate.toFixed(2)}` : ''}`}
                    className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs font-bold transition ${
                      isLoadingThis
                        ? 'animate-pulse bg-fuchsia-500/40 text-white ring-1 ring-fuchsia-300'
                        : isActive
                          ? 'bg-fuchsia-500 text-white'
                          : 'bg-fuchsia-500/15 text-fuchsia-200 hover:bg-fuchsia-500/30'
                    }`}
                  >
                    {isLoadingThis && <Loader2 className="h-3 w-3 animate-spin" />}
                    {label}
                  </button>
                );
              })}

              {activeVoiceId && onExportFullCover && (
                <button
                  type="button"
                  onClick={() => onExportFullCover(activeVoiceId, 'mp3')}
                  className="inline-flex items-center gap-1 rounded-lg bg-emerald-500/20 px-2.5 py-1 text-xs font-bold text-emerald-200 hover:bg-emerald-500/35"
                  title="ดาวน์โหลดเพลงเต็มเสียง AI (.MP3 320k)"
                >
                  <Download className="h-3.5 w-3.5" />
                  MP3
                </button>
              )}

              {onOpenVoiceStudio && (
                <button
                  type="button"
                  onClick={onOpenVoiceStudio}
                  className="rounded-lg border border-fuchsia-400/35 bg-fuchsia-500/15 px-2.5 py-1 text-xs font-semibold text-fuchsia-200 hover:bg-fuchsia-500/30"
                >
                  + โคลนเสียง
                </button>
              )}
            </div>
          </div>

          {/* Fader + VU Meter + Quick Duet / Solo AI Blend Presets */}
          {hasAiVocalLoaded ? (
            <div className="mt-3 grid grid-cols-1 items-center gap-3 border-t border-white/10 pt-3 lg:grid-cols-12">
              <div className="lg:col-span-6">
                <div className="mb-1.5 flex items-center justify-between gap-2">
                  <StemVuMeter
                    channel="ai_vocals"
                    clockStore={clockStore}
                    active={visible && !aiTrackDisabled && !aiDimmed}
                    color="#e879f9"
                    className="h-1.5 flex-1 overflow-hidden rounded-full bg-black/50"
                  />
                  <span
                    className="w-12 text-right font-mono-tech text-base font-bold tabular-nums"
                    style={{ color: aiDimmed ? '#64748b' : '#e879f9' }}
                  >
                    {levels.ai_vocals}%
                  </span>
                </div>
                <label className="sr-only" htmlFor="stem-slider-ai_vocals">
                  AI VOCALS (เสียงโคลน AI)
                </label>
                <input
                  id="stem-slider-ai_vocals"
                  type="range"
                  min={0}
                  max={150}
                  step={1}
                  value={levels.ai_vocals}
                  disabled={aiTrackDisabled}
                  aria-valuetext={`${levels.ai_vocals}%`}
                  onChange={(e) => onLevelChange('ai_vocals', Number(e.target.value))}
                  className="studio-slider"
                  style={sliderStyle(levels.ai_vocals, 0, 150, '#e879f9')}
                />
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 lg:col-span-6">
                <div className="flex items-center gap-1">
                  {[0, 50, 100, 125, 150].map((v) => (
                    <button
                      key={v}
                      type="button"
                      disabled={aiTrackDisabled}
                      onClick={() => onLevelChange('ai_vocals', v)}
                      className={`rounded px-2 py-1 font-mono-tech text-xs disabled:opacity-40 ${
                        v > 100
                          ? 'bg-fuchsia-500/20 font-semibold text-fuchsia-200 hover:bg-fuchsia-500/35'
                          : 'bg-white/8 text-slate-200 hover:bg-white/15'
                      }`}
                    >
                      {v}%
                    </button>
                  ))}
                  <button
                    type="button"
                    disabled={aiTrackDisabled}
                    onClick={() => onToggleMute('ai_vocals')}
                    className={`rounded px-2 py-1 font-mono-tech text-xs font-bold transition disabled:opacity-40 ${
                      muted.ai_vocals
                        ? 'bg-rose-500 text-white'
                        : 'bg-white/8 text-slate-300 hover:bg-white/15'
                    }`}
                  >
                    M
                  </button>
                  <button
                    type="button"
                    disabled={aiTrackDisabled}
                    onClick={() => onToggleSolo('ai_vocals')}
                    className={`rounded px-2 py-1 font-mono-tech text-xs font-bold transition disabled:opacity-40 ${
                      solo.ai_vocals
                        ? 'bg-amber-400 text-slate-950'
                        : 'bg-white/8 text-slate-300 hover:bg-white/15'
                    }`}
                  >
                    S
                  </button>
                </div>

                {onApplyVocalBlend && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => onApplyVocalBlend('duet')}
                      className="rounded-lg bg-fuchsia-500/20 px-2.5 py-1 text-xs font-semibold text-fuchsia-200 ring-1 ring-fuchsia-400/35 hover:bg-fuchsia-500/35"
                      title="เปิดเสียงศิลปิน 65% พร้อมเสียงโคลน AI 85% ร้องคู่กัน"
                    >
                      ร้องคู่ (Duet)
                    </button>
                    <button
                      type="button"
                      onClick={() => onApplyVocalBlend('solo_ai')}
                      className="rounded-lg bg-[#ff5a1f]/20 px-2.5 py-1 text-xs font-semibold text-[#ff8c3a] ring-1 ring-[#ff5a1f]/35 hover:bg-[#ff5a1f]/35"
                      title="ปิดเสียงศิลปินต้นฉบับ 0% เหลือเฉพาะเสียงโคลน AI 100%"
                    >
                      เสียง AI เดี่ยว
                    </button>
                    <button
                      type="button"
                      onClick={() => onApplyVocalBlend('orig_only')}
                      className="rounded-lg bg-white/8 px-2.5 py-1 text-xs font-semibold text-slate-200 hover:bg-white/15"
                      title="เปิดเสียงศิลปินต้นฉบับ 100% ปิดเสียง AI 0%"
                    >
                      ต้นฉบับ
                    </button>
                  </div>
                )}
              </div>
            </div>
          ) : loadingVoiceId ? (
            <div className="mt-2.5 flex items-center gap-2 rounded-lg border border-fuchsia-400/30 bg-fuchsia-500/15 px-3 py-2 text-xs font-semibold text-fuchsia-100">
              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-fuchsia-300" />
              <span>
                กำลังโหลดเสียงโคลน{' '}
                {(() => {
                  const target = voiceCovers.find((c) => getVoiceCoverKey(c) === loadingVoiceId);
                  return target ? `"${getVoiceCoverLabel(target)}"` : '';
                })()}{' '}
                เข้าแทร็ก 5... (โหลดครั้งเดียวแล้วแคชไว้ในเครื่อง ครั้งต่อไปสลับได้ทันที)
              </span>
            </div>
          ) : convertingVoiceLabel ? (
            <div className="mt-2.5 flex items-center gap-2 rounded-lg border border-amber-400/30 bg-amber-500/12 px-3 py-2 text-xs font-semibold text-amber-200">
              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-amber-300" />
              <span>
                กำลังสร้างเสียงโคลน {convertingVoiceLabel} — เสร็จแล้วจะโหลดเข้าแทร็ก 5 ให้อัตโนมัติครับ
              </span>
            </div>
          ) : (
            <p className="mt-2 text-xs text-slate-400">
              {voiceCovers.length > 0
                ? 'กดเลือกเวอร์ชันเสียงโคลนด้านบนเพื่อโหลดเข้าแทร็กที่ 5 แล้วปรับร้องคู่กับศิลปินต้นฉบับได้ทันที'
                : 'ยังไม่มีเวอร์ชันเสียงโคลนของเพลงนี้ — กด "+ โคลนเสียง" เพื่อสร้างเสียงคุณมาเปิดคู่กับศิลปินได้เลย'}
            </p>
          )}
        </div>
      )}

      {/* Pitch, Tempo & Master Controls */}
      <div className="mt-4 grid grid-cols-1 gap-3 md:grid-cols-3">
        {/* Pitch Shift */}
        <div className={`rounded-xl border border-white/8 bg-[#181b25] p-3.5 ${stemsDisabled ? 'opacity-55' : ''}`}>
          <div className="mb-1 flex items-center justify-between">
            <label htmlFor="pitch-slider" className="text-xs font-semibold text-slate-200">
              คีย์เสียง (PITCH KEY)
            </label>
            <span className="font-mono-tech text-sm font-bold text-[#ff8c3a]">
              {pitchSemitones > 0 ? `+${pitchSemitones}` : pitchSemitones} st
            </span>
          </div>
          <input
            id="pitch-slider"
            type="range"
            min={-6}
            max={6}
            step={1}
            value={pitchSemitones}
            disabled={stemsDisabled}
            aria-valuetext={`${pitchSemitones} semitones`}
            onChange={(e) => onPitchChange(Number(e.target.value))}
            className="studio-slider"
            style={sliderStyle(pitchSemitones, -6, 6, '#ff8c3a')}
          />
          <div className="mt-1 flex items-center justify-between gap-2">
            <div className="flex gap-1">
              <button
                type="button"
                disabled={stemsDisabled || pitchSemitones <= -6}
                onClick={() => onPitchChange(pitchSemitones - 1)}
                className="rounded-md bg-white/8 px-2.5 py-1 font-mono-tech text-xs font-bold hover:bg-white/15 disabled:opacity-35"
              >
                -1
              </button>
              <button
                type="button"
                disabled={stemsDisabled}
                onClick={() => onPitchChange(0)}
                className="rounded-md bg-white/8 px-2.5 py-1 font-mono-tech text-xs hover:bg-white/15 disabled:opacity-35"
              >
                0
              </button>
              <button
                type="button"
                disabled={stemsDisabled || pitchSemitones >= 6}
                onClick={() => onPitchChange(pitchSemitones + 1)}
                className="rounded-md bg-white/8 px-2.5 py-1 font-mono-tech text-xs font-bold hover:bg-white/15 disabled:opacity-35"
              >
                +1
              </button>
            </div>
            <label className="flex cursor-pointer items-center gap-1.5 text-[11px] text-slate-300">
              <input
                type="checkbox"
                checked={lockDrumsPitch}
                disabled={stemsDisabled}
                onChange={onToggleLockDrumsPitch}
                className="h-3.5 w-3.5 accent-[#ff5a1f]"
              />
              ล็อกคีย์กลอง
            </label>
          </div>
        </div>

        {/* Tempo */}
        <div className="rounded-xl border border-white/8 bg-[#181b25] p-3.5">
          <div className="mb-1 flex items-center justify-between">
            <label htmlFor="tempo-slider" className="text-xs font-semibold text-slate-200">
              ความเร็ว (TEMPO)
            </label>
            <span className="font-mono-tech text-sm font-bold text-cyan-300">
              {tempoRate.toFixed(2)}x
            </span>
          </div>
          <input
            id="tempo-slider"
            type="range"
            min={0.75}
            max={1.25}
            step={0.05}
            value={tempoRate}
            disabled={!hasActiveSong && !engineLoaded}
            aria-valuetext={`${Math.round(tempoRate * 100)}% speed`}
            onChange={(e) => onTempoChange(Number(e.target.value))}
            className="studio-slider"
            style={sliderStyle(tempoRate, 0.75, 1.25, '#22d3ee')}
          />
          <div className="mt-1 flex gap-1.5">
            {[0.85, 1.0, 1.15].map((preset) => (
              <button
                key={preset}
                type="button"
                disabled={!hasActiveSong && !engineLoaded}
                onClick={() => onTempoChange(preset)}
                className={`rounded-md px-2.5 py-1 font-mono-tech text-xs transition disabled:opacity-40 ${
                  Math.abs(tempoRate - preset) < 0.01
                    ? 'bg-cyan-400/20 text-cyan-200 ring-1 ring-cyan-400/50'
                    : 'bg-white/8 text-slate-300 hover:bg-white/15'
                }`}
              >
                {preset.toFixed(2)}x
              </button>
            ))}
          </div>
        </div>

        {/* Master Output */}
        <div className="rounded-xl border border-white/8 bg-[#181b25] p-3.5">
          <div className="mb-1 flex items-center justify-between">
            <label
              htmlFor="master-slider"
              className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-200"
            >
              <Volume2 className="h-3.5 w-3.5 text-emerald-400" />
              MASTER OUT
            </label>
            <span className="font-mono-tech text-sm font-bold text-emerald-300">
              {masterVolume}%
            </span>
          </div>
          <input
            id="master-slider"
            type="range"
            min={0}
            max={100}
            step={1}
            value={masterVolume}
            aria-valuetext={`${masterVolume}%`}
            onChange={(e) => onMasterVolumeChange(Number(e.target.value))}
            className="studio-slider"
            style={sliderStyle(masterVolume, 0, 100, '#34d399')}
          />
          <div className="mt-1 flex items-center justify-between text-[11px] text-slate-400">
            <span>โหมดคาราโอเกะด่วน:</span>
            <button
              type="button"
              disabled={stemsDisabled}
              onClick={() => onLevelChange('vocals', levels.vocals > 10 ? 0 : 100)}
              className="rounded-md bg-[#ff5a1f]/20 px-2.5 py-1 font-semibold text-[#ff8c3a] ring-1 ring-[#ff5a1f]/40 hover:bg-[#ff5a1f]/30 disabled:opacity-40"
            >
              {levels.vocals > 10 ? 'ตัดเสียงร้อง 0%' : 'เปิดเสียงร้อง 100%'}
            </button>
          </div>
        </div>
      </div>
    </section>
  );
});
