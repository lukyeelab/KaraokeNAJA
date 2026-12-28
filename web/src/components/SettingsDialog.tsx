'use client';

import { memo, useEffect, useId, useRef, type CSSProperties } from 'react';
import { Cloud, Cpu, Database, HardDrive, RotateCcw, Settings, Trash2, Type, X } from 'lucide-react';
import {
  AUDIO_FORMAT_META,
  LYRICS_FONT_OPTIONS,
  clampLyricsFontScale,
  resolveLyricsFontFamily,
  type AudioFormat,
  type RoomSettings,
  type WorkerHealthStatus,
} from '@/lib/types';
import type { TabletCapabilityReport } from '@/lib/ai/tablet-capability';
import type { CacheStats } from '@/lib/cache/indexeddb-cache';

interface SettingsDialogProps {
  open: boolean;
  settings: RoomSettings;
  workerStatus: WorkerHealthStatus | null;
  tabletCapability: TabletCapabilityReport | null;
  cacheStats: CacheStats;
  onUpdateSettings: (patch: Partial<RoomSettings>) => void;
  onClearCache: () => void;
  onRefreshWorkerStatus: () => void;
  onClose: () => void;
}

function formatMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export const SettingsDialog = memo(function SettingsDialog({
  open,
  settings,
  workerStatus,
  tabletCapability,
  cacheStats,
  onUpdateSettings,
  onClearCache,
  onRefreshWorkerStatus,
  onClose,
}: SettingsDialogProps) {
  const titleId = useId();
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    else if (!open && dialog.open) dialog.close();
  }, [open]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const handleClose = () => {
      dialog.returnValue = '';
      onCloseRef.current();
    };
    dialog.addEventListener('close', handleClose);
    return () => dialog.removeEventListener('close', handleClose);
  }, []);

  const formats: AudioFormat[] = ['flac', 'opus', 'wav'];
  const usedMb = cacheStats.totalBytes / (1024 * 1024);
  const pct = Math.min(100, Math.round((usedMb / Math.max(1, settings.indexedDbQuotaMb)) * 100));
  const activeLyricsScale = clampLyricsFontScale(settings.lyricsFontScale);
  const previewFontFamily = resolveLyricsFontFamily(
    settings.lyricsFont,
    settings.lyricsCustomFont
  );
  const scaleSliderStyle = {
    '--control-value': String(Math.round(activeLyricsScale * 100)),
    '--attr-min': '75',
    '--attr-max': '165',
    '--slider-fill-color': '#ff7a2f',
  } as CSSProperties;

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      {...({ closedby: 'any' } as Record<string, string>)}
      className="studio-dialog"
    >
      <div className="flex items-center justify-between border-b border-white/10 px-5 py-4">
        <h1 id={titleId} className="inline-flex items-center gap-2 font-display text-lg font-bold text-white">
          <Settings className="h-5 w-5 text-[#ff7a2f]" />
          ตั้งค่าห้อง (ฟอนต์ซับ / เสียง / AI / แคช)
        </h1>
        <button
          type="button"
          onClick={() => dialogRef.current?.close()}
          className="rounded-lg p-1.5 text-slate-400 hover:bg-white/10 hover:text-white"
          aria-label="ปิด"
        >
          <X className="h-5 w-5" />
        </button>
      </div>

      <div className="max-h-[78vh] space-y-5 overflow-y-auto p-5 text-sm">
        {/* 1. Per-Room Karaoke Subtitle Font & Size */}
        <section className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="inline-flex items-center gap-1.5 font-display text-xs font-bold uppercase tracking-wider text-[#ff8c3a]">
              <Type className="h-3.5 w-3.5" />
              1. ฟอนต์และขนาดเนื้อเพลงคาราโอเกะ (ประจำห้องนี้)
            </h2>
            <button
              type="button"
              onClick={() =>
                onUpdateSettings({
                  lyricsFont: 'plex_looped',
                  lyricsCustomFont: '',
                  lyricsFontScale: 1.0,
                })
              }
              className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-white/5 px-2 py-1 text-[11px] font-medium text-slate-300 transition hover:bg-white/10 hover:text-white"
            >
              <RotateCcw className="h-3 w-3" />
              รีเซ็ตค่าเริ่มต้น
            </button>
          </div>

          {/* Live Karaoke Subtitle Preview */}
          <div className="overflow-hidden rounded-xl border border-white/12 bg-gradient-to-b from-[#0b0e16] to-[#131722] px-4 py-3.5 text-center">
            <p
              style={{
                fontFamily: previewFontFamily,
                fontSize: `${(1.35 * activeLyricsScale).toFixed(3)}rem`,
                textShadow: '0 2px 8px rgba(0,0,0,0.9)',
              }}
              className="font-bold leading-snug"
            >
              <span className="relative inline-block">
                <span className="text-white/95">ตอนที่เราคบกันฉันรอตั้งนานเป็นชาติเลย</span>
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-0 text-[#ff8c3a]"
                  style={{ clipPath: 'inset(0 52% 0 0)' }}
                >
                  ตอนที่เราคบกันฉันรอตั้งนานเป็นชาติเลย
                </span>
              </span>
            </p>
            <p
              style={{
                fontFamily: previewFontFamily,
                fontSize: `${(0.88 * activeLyricsScale).toFixed(3)}rem`,
              }}
              className="mt-1 font-medium text-slate-300/90"
            >
              แฟนคนนั้น ที่เธอภูมิใจ
            </p>
          </div>

          {/* Built-in Thai Fonts Grid */}
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            {LYRICS_FONT_OPTIONS.map((opt) => {
              const active = (settings.lyricsFont || 'plex_looped') === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => onUpdateSettings({ lyricsFont: opt.id })}
                  className={`rounded-xl border px-3 py-2.5 text-left transition ${
                    active
                      ? 'border-[#ff5a1f] bg-[#ff5a1f]/15 text-white'
                      : 'border-white/10 bg-white/5 text-slate-300 hover:bg-white/10'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-bold text-white">{opt.label}</span>
                    <span className="rounded bg-white/10 px-1.5 py-0.5 text-[10px] text-slate-300">
                      {opt.tag}
                    </span>
                  </div>
                  <div
                    style={{ fontFamily: opt.cssFamily }}
                    className="mt-1 truncate text-base font-bold text-amber-100/95"
                  >
                    {opt.sample}
                  </div>
                </button>
              );
            })}
          </div>

          {/* Custom Local Font Name (Optional) */}
          <div className="rounded-xl border border-white/10 bg-black/30 p-3">
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <label
                htmlFor="settings-custom-lyric-font"
                className="text-xs font-semibold text-slate-200"
              >
                ระบุชื่อฟอนต์เองจากเครื่องนี้ (ไม่บังคับ)
              </label>
              {settings.lyricsCustomFont && (
                <button
                  type="button"
                  onClick={() => onUpdateSettings({ lyricsCustomFont: '' })}
                  className="text-[11px] text-amber-300 hover:underline"
                >
                  ล้างชื่อฟอนต์เอง
                </button>
              )}
            </div>
            <input
              id="settings-custom-lyric-font"
              type="text"
              value={settings.lyricsCustomFont || ''}
              onChange={(e) => onUpdateSettings({ lyricsCustomFont: e.target.value })}
              placeholder="เช่น TH Sarabun New, Angsana New, Cordia New, Prompt..."
              className="w-full rounded-lg border border-white/12 bg-[#0d1018] px-3 py-2 text-xs text-white placeholder:text-slate-500 focus:border-[#ff5a1f]/60 focus:outline-none"
            />
          </div>

          {/* Per-Room Font Size Scale */}
          <div className="rounded-xl border border-white/10 bg-black/30 p-3">
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <label
                htmlFor="settings-lyric-size-slider"
                className="text-xs font-semibold text-slate-200"
              >
                ขนาดซับเนื้อร้องของห้องนี้
              </label>
              <span className="font-mono-tech text-xs font-bold text-[#ff8c3a]">
                {Math.round(activeLyricsScale * 100)}%
              </span>
            </div>
            <input
              id="settings-lyric-size-slider"
              type="range"
              min={75}
              max={165}
              step={5}
              value={Math.round(activeLyricsScale * 100)}
              onChange={(e) =>
                onUpdateSettings({
                  lyricsFontScale: clampLyricsFontScale(Number(e.target.value) / 100),
                })
              }
              className="studio-slider"
              style={scaleSliderStyle}
            />
            <div className="mt-2 flex flex-wrap gap-1.5">
              {[
                { label: 'เล็ก 85%', val: 0.85 },
                { label: 'มาตรฐาน 100%', val: 1.0 },
                { label: 'คาราโอเกะใหญ่ 120%', val: 1.2 },
                { label: 'จอทีวีใหญ่ 140%', val: 1.4 },
              ].map((preset) => {
                const isSelected = Math.abs(activeLyricsScale - preset.val) < 0.02;
                return (
                  <button
                    key={preset.val}
                    type="button"
                    onClick={() => onUpdateSettings({ lyricsFontScale: preset.val })}
                    className={`rounded-lg px-2.5 py-1 text-[11px] font-semibold transition ${
                      isSelected
                        ? 'bg-[#ff5a1f] text-white'
                        : 'bg-white/8 text-slate-300 hover:bg-white/15'
                    }`}
                  >
                    {preset.label}
                  </button>
                );
              })}
            </div>
          </div>
        </section>

        {/* 2. Audio Format Selector (FLAC default + Replace Existing) */}
        <section className="space-y-2.5">
          <h2 className="font-display text-xs font-bold uppercase tracking-wider text-amber-300">
            2. รูปแบบไฟล์เสียงที่เก็บบน Google Drive 5TB
          </h2>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            {formats.map((fmt) => {
              const meta = AUDIO_FORMAT_META[fmt];
              const active = settings.audioFormat === fmt;
              return (
                <button
                  key={fmt}
                  type="button"
                  onClick={() => onUpdateSettings({ audioFormat: fmt })}
                  className={`rounded-xl border p-3 text-left transition ${
                    active
                      ? 'border-[#ff5a1f] bg-[#ff5a1f]/15 text-white'
                      : 'border-white/10 bg-white/5 text-slate-300 hover:bg-white/10'
                  }`}
                >
                  <div className="font-mono-tech text-sm font-bold">{meta.badge}</div>
                  <div className="mt-1 text-[11px] leading-snug text-slate-400">{meta.summary}</div>
                </button>
              );
            })}
          </div>
          <label className="flex cursor-pointer items-center gap-2 rounded-xl border border-white/10 bg-black/30 px-3.5 py-2.5 text-xs text-slate-200">
            <input
              type="checkbox"
              checked={settings.replaceExistingFormat}
              onChange={(e) => onUpdateSettings({ replaceExistingFormat: e.target.checked })}
              className="h-4 w-4 accent-[#ff5a1f]"
            />
            <span>
              <strong>สร้างฟอร์แมตใหม่เพิ่มเมื่อสลับรูปแบบ (เก็บไฟล์เดิมไว้ด้วย)</strong> — เก็บทุกฟอร์แมตไว้ในโฟลเดอร์เพลงเดียวกันบน Drive 5TB โดยไม่ลบไฟล์เดิม
            </span>
          </label>
        </section>

        {/* 3. 3-Tier AI Routing Status */}
        <section className="space-y-2.5">
          <div className="flex items-center justify-between">
            <h2 className="font-display text-xs font-bold uppercase tracking-wider text-cyan-300">
              3. สถานะระบบประมวลผล AI 3 ชั้น (Auto-Fallback)
            </h2>
            <button
              type="button"
              onClick={onRefreshWorkerStatus}
              className="text-xs text-cyan-300 underline hover:text-cyan-200"
            >
              รีเฟรชสถานะ
            </button>
          </div>

          <div className="space-y-2 text-xs">
            {/* Tier 1 */}
            <div className="rounded-xl border border-white/10 bg-white/5 p-3">
              <div className="flex items-center justify-between">
                <span className="inline-flex items-center gap-1.5 font-semibold text-white">
                  <Cpu className="h-4 w-4 text-cyan-300" />
                  Tier 1: Tablet / Browser Device Info (เครื่องนี้)
                </span>
                <span
                  className={`rounded-full px-2 py-0.5 font-mono-tech text-[10px] ${
                    tabletCapability?.supported
                      ? 'bg-emerald-500/20 text-emerald-300'
                      : 'bg-amber-500/20 text-amber-200'
                  }`}
                >
                  {tabletCapability?.supported ? 'READY' : 'AUTO-SKIP'}
                </span>
              </div>
              <p className="mt-1 text-[11px] text-slate-400">
                {tabletCapability?.reason || 'กำลังตรวจสอบความสามารถ GPU บนเครื่องนี้...'}
              </p>
              <p className="mt-1 text-[11px] text-emerald-300/90">
                iPad/Tablet จะไม่มีวันดาวน์โหลดโมเดล AI ลงเครื่อง — โมเดล AI ทั้งหมด (Demucs, Whisper, MMS_FA, RVC, UVR5) เก็บแคชล่วงหน้าไว้บนคอมที่บ้าน (worker/.cache) และดาวน์โหลดครั้งเดียวบน PC เท่านั้นหากยังไม่มี
              </p>
            </div>

            {/* Tier 2 */}
            <div className="rounded-xl border border-white/10 bg-white/5 p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 font-semibold text-white">
                  <HardDrive className="h-4 w-4 text-[#ff7a2f]" />
                  Tier 2: คอมที่บ้าน (Multi-PC AI Cluster + Cloudflare Tunnel)
                </span>
                <span
                  className={`rounded-full px-2 py-0.5 font-mono-tech text-[10px] ${
                    workerStatus?.homePc.online
                      ? 'bg-emerald-500/20 text-emerald-300'
                      : 'bg-white/10 text-slate-400'
                  }`}
                >
                  {workerStatus?.homePc.online
                    ? (workerStatus.homePc.onlineCount ?? 1) > 1
                      ? `ONLINE • ${workerStatus.homePc.onlineCount} เครื่อง (${workerStatus.homePc.idleCount ?? 0} ว่าง)`
                      : `ONLINE (${workerStatus.homePc.gpu || 'GPU'})`
                    : workerStatus?.homePc.configured
                      ? 'OFFLINE (ปิดคอมอยู่)'
                      : 'NOT SET'}
                </span>
              </div>
              <p className="mt-1 text-[11px] text-slate-400">
                รันโมเดล Demucs, Whisper, MMS_FA, RVC, UVR5 จาก worker/.cache บนคอมที่บ้านโดยตรง • รองรับเปิดช่วยกันได้หลายเครื่อง (1 เครื่องหลัก + กี่เครื่องช่วยก็ได้) แบ่งงานแยกเสียงขนานอัตโนมัติ
              </p>
              {workerStatus?.homePc.workers && workerStatus.homePc.workers.length > 0 && (
                <div className="mt-2.5 space-y-1.5 border-t border-white/8 pt-2">
                  {workerStatus.homePc.workers.map((node) => {
                    const isBusy = Boolean(node.busyLane1 || node.busyLane2);
                    return (
                      <div
                        key={node.workerId}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-black/30 px-2.5 py-1.5 text-[11px]"
                      >
                        <div className="flex min-w-0 items-center gap-1.5">
                          <span
                            className={`h-2 w-2 shrink-0 rounded-full ${
                              isBusy ? 'animate-pulse bg-amber-400' : 'bg-emerald-400'
                            }`}
                          />
                          <span
                            className={`shrink-0 rounded px-1.5 py-0.5 font-bold ${
                              node.role === 'primary'
                                ? 'bg-[#ff5a1f]/20 text-[#ff8c52]'
                                : 'bg-cyan-500/20 text-cyan-200'
                            }`}
                          >
                            {node.role === 'primary' ? 'เครื่องหลัก' : 'เครื่องช่วย'}
                          </span>
                          <span className="truncate font-mono-tech font-semibold text-white">
                            {node.workerId}
                          </span>
                          <span className="truncate text-slate-400">
                            • {node.gpu || 'GPU'}
                            {typeof node.vramGb === 'number' && node.vramGb > 0
                              ? ` (${node.vramGb}GB)`
                              : ''}
                          </span>
                        </div>
                        <span
                          className={`truncate font-medium ${
                            isBusy ? 'text-amber-300' : 'text-emerald-300'
                          }`}
                        >
                          {isBusy ? node.currentTaskLabel || 'กำลังทำงาน...' : 'พร้อมรับงาน'}
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Tier 3 */}
            <div className="rounded-xl border border-white/10 bg-white/5 p-3">
              <div className="flex items-center justify-between">
                <span className="inline-flex items-center gap-1.5 font-semibold text-white">
                  <Cloud className="h-4 w-4 text-purple-300" />
                  Tier 3: Modal Cloud GPU (สำรองเมื่อปิดคอม)
                </span>
                <span
                  className={`rounded-full px-2 py-0.5 font-mono-tech text-[10px] ${
                    workerStatus?.modal.configured
                      ? 'bg-purple-500/20 text-purple-200'
                      : 'bg-white/10 text-slate-400'
                  }`}
                >
                  {workerStatus?.modal.configured ? 'STANDBY (LANE 1 ONLY)' : 'NOT SET'}
                </span>
              </div>
              <p className="mt-1 text-[11px] text-slate-400">
                {workerStatus?.modal.note || 'ป้องกันค่าใช้จ่าย: รับเฉพาะ Lane 1 เพลงเร่งด่วนเท่านั้น'}
              </p>
            </div>

            {/* Storage & DB */}
            <div className="grid grid-cols-2 gap-2">
              <div className="rounded-xl border border-white/10 bg-black/30 p-2.5">
                <div className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-slate-200">
                  <Database className="h-3.5 w-3.5 text-emerald-300" />
                  Supabase DB
                </div>
                <p className="mt-0.5 text-[11px] text-slate-400">
                  {workerStatus?.supabaseConfigured ? 'เชื่อมต่อ Supabase แล้ว' : 'โหมด Local Dev Store'}
                </p>
              </div>
              <div className="rounded-xl border border-white/10 bg-black/30 p-2.5">
                <div className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-slate-200">
                  <HardDrive className="h-3.5 w-3.5 text-blue-300" />
                  Google Drive 5TB (`Code.gs`)
                </div>
                <p className="mt-0.5 text-[11px] text-slate-400">
                  {workerStatus?.driveConfigured ? 'เชื่อมต่อ Code.gs แล้ว' : 'ยังไม่ตั้งค่า GAS_WEBAPP_URL'}
                </p>
              </div>
            </div>
          </div>
        </section>

        {/* 4. IndexedDB Cache on Host Tablet */}
        <section className="space-y-2.5">
          <div className="flex items-center justify-between">
            <h2 className="font-display text-xs font-bold uppercase tracking-wider text-emerald-300">
              4. แคชในเครื่อง Tablet (IndexedDB — โหลดซ้ำ 0.1 วิ)
            </h2>
            <button
              type="button"
              onClick={onClearCache}
              className="inline-flex items-center gap-1 rounded-lg bg-rose-500/15 px-2.5 py-1 text-xs text-rose-200 hover:bg-rose-500/25"
            >
              <Trash2 className="h-3.5 w-3.5" />
              ล้างแคชทั้งหมด
            </button>
          </div>
          <div className="rounded-xl border border-white/10 bg-white/5 p-3 text-xs">
            <div className="mb-1.5 flex justify-between text-slate-300">
              <span>เก็บแล้ว {cacheStats.songCount} เพลง ({formatMb(cacheStats.totalBytes)})</span>
              <span className="font-mono-tech">โควต้า {(settings.indexedDbQuotaMb / 1024).toFixed(1)} GB</span>
            </div>
            <div className="h-2 w-full overflow-hidden rounded-full bg-black/50">
              <div className="h-full rounded-full bg-emerald-400" style={{ width: `${pct}%` }} />
            </div>
          </div>
        </section>
      </div>
    </dialog>
  );
});
