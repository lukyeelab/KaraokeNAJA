'use client';

import type { CSSProperties } from 'react';
import { Disc3, Drum, Guitar, Mic2, RotateCcw, Sliders, Volume2 } from 'lucide-react';
import {
  AUDIO_FORMAT_META,
  STEM_NAMES,
  type AudioFormat,
  type StemFlags,
  type StemLevels,
  type StemName,
} from '@/lib/types';
import type { StemMeterSnapshot } from '@/lib/audio/stem-mixer-engine';

interface BandBoxMixerProps {
  levels: StemLevels;
  muted: StemFlags;
  solo: StemFlags;
  meters: StemMeterSnapshot;
  masterVolume: number;
  pitchSemitones: number;
  tempoRate: number;
  lockDrumsPitch: boolean;
  audioFormat: AudioFormat;
  engineBackend: string;
  disabled?: boolean;
  onLevelChange: (stem: StemName, value: number) => void;
  onToggleMute: (stem: StemName) => void;
  onToggleSolo: (stem: StemName) => void;
  onMasterVolumeChange: (value: number) => void;
  onPitchChange: (semitones: number) => void;
  onTempoChange: (rate: number) => void;
  onToggleLockDrumsPitch: () => void;
  onResetAll: () => void;
  onOpenSettings: () => void;
}

const STEM_UI: Record<
  StemName,
  { label: string; thai: string; color: string; icon: typeof Mic2 }
> = {
  vocals: { label: 'VOCALS', thai: 'เสียงนักร้อง', color: '#ff7a2f', icon: Mic2 },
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

export function BandBoxMixer({
  levels,
  muted,
  solo,
  meters,
  masterVolume,
  pitchSemitones,
  tempoRate,
  lockDrumsPitch,
  audioFormat,
  engineBackend,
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
}: BandBoxMixerProps) {
  const anySolo = STEM_NAMES.some((s) => solo[s]);
  const formatMeta = AUDIO_FORMAT_META[audioFormat];

  return (
    <section
      aria-label="JBL BandBox Trio Stem AI Mixer"
      className="rounded-2xl border border-white/10 bg-[#131722]/95 p-4 shadow-2xl md:p-5"
    >
      {/* Hardware Console Header */}
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3 border-b border-white/10 pb-3">
        <div className="flex items-center gap-2.5">
          <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-[#ff5a1f]/20 text-[#ff7a2f] ring-1 ring-[#ff5a1f]/40">
            <Sliders className="h-5 w-5" />
          </div>
          <div>
            <h2 className="font-display text-base font-bold tracking-wide text-white">
              STEM AI CONSOLE <span className="text-[#ff7a2f]">4-CH</span>
            </h2>
            <p className="text-xs text-slate-400">
              ปรับอิสระ 0–100% แบบ JBL BandBox Trio • Engine:{' '}
              <span className="font-mono-tech text-slate-200">{engineBackend}</span>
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
            disabled={disabled}
            className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-white/5 px-3 py-1.5 text-xs font-medium text-slate-200 transition hover:bg-white/10 disabled:opacity-40"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            รีเซ็ต
          </button>
        </div>
      </div>

      {/* 4 Stem Channel Strips */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {STEM_NAMES.map((stem) => {
          const ui = STEM_UI[stem];
          const Icon = ui.icon;
          const level = levels[stem];
          const isMuted = muted[stem];
          const isSolo = solo[stem];
          const dimmed = isMuted || (anySolo && !isSolo);
          const meterVal = dimmed ? 0 : meters[stem];

          return (
            <div
              key={stem}
              className={`rounded-xl border p-3.5 transition ${
                dimmed
                  ? 'border-white/5 bg-[#0f131d]/70 opacity-65'
                  : 'border-white/10 bg-[#181e2d]'
              }`}
            >
              <div className="mb-2 flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span
                    className="flex h-8 w-8 items-center justify-center rounded-lg"
                    style={{
                      backgroundColor: `${ui.color}22`,
                      color: ui.color,
                    }}
                  >
                    <Icon className="h-4 w-4" />
                  </span>
                  <div>
                    <div className="font-display text-xs font-bold tracking-wider text-white">
                      {ui.label}
                    </div>
                    <div className="text-[11px] text-slate-400">{ui.thai}</div>
                  </div>
                </div>
                <span
                  className="font-mono-tech text-lg font-bold tabular-nums"
                  style={{ color: dimmed ? '#64748b' : ui.color }}
                >
                  {level}%
                </span>
              </div>

              {/* Live LED VU Bar */}
              <div className="mb-2 h-1.5 w-full overflow-hidden rounded-full bg-black/50">
                <div
                  className="h-full rounded-full transition-[width] duration-75"
                  style={{
                    width: `${meterVal}%`,
                    backgroundColor: ui.color,
                  }}
                />
              </div>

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
                disabled={disabled}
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
                    disabled={disabled}
                    onClick={() => onLevelChange(stem, 0)}
                    className="rounded bg-white/5 px-1.5 py-1 font-mono-tech text-[10px] text-slate-300 hover:bg-white/10"
                  >
                    0%
                  </button>
                  <button
                    type="button"
                    disabled={disabled}
                    onClick={() => onLevelChange(stem, 50)}
                    className="rounded bg-white/5 px-1.5 py-1 font-mono-tech text-[10px] text-slate-300 hover:bg-white/10"
                  >
                    50%
                  </button>
                  <button
                    type="button"
                    disabled={disabled}
                    onClick={() => onLevelChange(stem, 100)}
                    className="rounded bg-white/5 px-1.5 py-1 font-mono-tech text-[10px] text-slate-300 hover:bg-white/10"
                  >
                    100%
                  </button>
                </div>

                <div className="flex gap-1">
                  <button
                    type="button"
                    disabled={disabled}
                    onClick={() => onToggleMute(stem)}
                    className={`rounded px-2 py-1 font-mono-tech text-[11px] font-bold transition ${
                      isMuted
                        ? 'bg-rose-500 text-white'
                        : 'bg-white/8 text-slate-300 hover:bg-white/15'
                    }`}
                  >
                    M
                  </button>
                  <button
                    type="button"
                    disabled={disabled}
                    onClick={() => onToggleSolo(stem)}
                    className={`rounded px-2 py-1 font-mono-tech text-[11px] font-bold transition ${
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

      {/* Pitch, Tempo & Master Controls */}
      <div className="mt-4 grid grid-cols-1 gap-3 md:grid-cols-3">
        {/* Pitch Shift */}
        <div className="rounded-xl border border-white/10 bg-[#181e2d] p-3.5">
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
            disabled={disabled}
            aria-valuetext={`${pitchSemitones} semitones`}
            onChange={(e) => onPitchChange(Number(e.target.value))}
            className="studio-slider"
            style={sliderStyle(pitchSemitones, -6, 6, '#ff8c3a')}
          />
          <div className="mt-1 flex items-center justify-between gap-2">
            <div className="flex gap-1">
              <button
                type="button"
                disabled={disabled || pitchSemitones <= -6}
                onClick={() => onPitchChange(pitchSemitones - 1)}
                className="rounded-md bg-white/8 px-2.5 py-1 font-mono-tech text-xs font-bold hover:bg-white/15 disabled:opacity-35"
              >
                -1
              </button>
              <button
                type="button"
                disabled={disabled}
                onClick={() => onPitchChange(0)}
                className="rounded-md bg-white/8 px-2.5 py-1 font-mono-tech text-xs hover:bg-white/15"
              >
                0
              </button>
              <button
                type="button"
                disabled={disabled || pitchSemitones >= 6}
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
                onChange={onToggleLockDrumsPitch}
                className="h-3.5 w-3.5 accent-[#ff5a1f]"
              />
              ล็อกคีย์กลอง
            </label>
          </div>
        </div>

        {/* Tempo */}
        <div className="rounded-xl border border-white/10 bg-[#181e2d] p-3.5">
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
            disabled={disabled}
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
                disabled={disabled}
                onClick={() => onTempoChange(preset)}
                className={`rounded-md px-2.5 py-1 font-mono-tech text-xs transition ${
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
        <div className="rounded-xl border border-white/10 bg-[#181e2d] p-3.5">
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
              disabled={disabled}
              onClick={() => onLevelChange('vocals', levels.vocals > 10 ? 0 : 100)}
              className="rounded-md bg-[#ff5a1f]/20 px-2.5 py-1 font-semibold text-[#ff8c3a] ring-1 ring-[#ff5a1f]/40 hover:bg-[#ff5a1f]/30"
            >
              {levels.vocals > 10 ? 'ตัดเสียงร้อง 0%' : 'เปิดเสียงร้อง 100%'}
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}
