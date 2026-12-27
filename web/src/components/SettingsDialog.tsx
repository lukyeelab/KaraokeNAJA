'use client';

import { memo, useEffect, useId, useRef } from 'react';
import { Cloud, Cpu, Database, HardDrive, Settings, Trash2, X } from 'lucide-react';
import {
  AUDIO_FORMAT_META,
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
          ตั้งค่าระบบ (Audio Format / AI 3-Tier / Cache)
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
        {/* 1. Audio Format Selector (FLAC default + Replace Existing) */}
        <section className="space-y-2.5">
          <h2 className="font-display text-xs font-bold uppercase tracking-wider text-amber-300">
            1. รูปแบบไฟล์เสียงที่เก็บบน Google Drive 5TB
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

        {/* 2. 3-Tier AI Routing Status */}
        <section className="space-y-2.5">
          <div className="flex items-center justify-between">
            <h2 className="font-display text-xs font-bold uppercase tracking-wider text-cyan-300">
              2. สถานะระบบประมวลผล AI 3 ชั้น (Auto-Fallback)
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

        {/* 3. IndexedDB Cache on Host Tablet */}
        <section className="space-y-2.5">
          <div className="flex items-center justify-between">
            <h2 className="font-display text-xs font-bold uppercase tracking-wider text-emerald-300">
              3. แคชในเครื่อง Tablet (IndexedDB — โหลดซ้ำ 0.1 วิ)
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
