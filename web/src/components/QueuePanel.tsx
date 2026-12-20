'use client';

import {
  ArrowDown,
  ArrowUp,
  ChevronUpCircle,
  HardDrive,
  ListMusic,
  Play,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import type { AudioFormat, QueueItem } from '@/lib/types';

interface QueuePanelProps {
  playing: QueueItem | null;
  queued: QueueItem[];
  wishlistCount: number;
  wishlist: QueueItem[];
  cachedKeys: Set<string>;
  roomAudioFormat: AudioFormat;
  onAddSongClick: () => void;
  onPlayItem: (queueItemId: string) => void;
  onPlayNext: (queueItemId: string) => void;
  onMove: (queueItemId: string, dir: 'move_up' | 'move_down') => void;
  onRemove: (queueItemId: string) => void;
  onReprocessFormat: (queueItemId: string) => void;
}

function statusBadge(item: QueueItem, inIndexedDb: boolean) {
  if (item.mode === 'karaoke_direct') {
    return { text: 'Direct Karaoke', cls: 'bg-emerald-500/20 text-emerald-300 border-emerald-400/30' };
  }
  if (inIndexedDb) {
    return { text: 'IndexedDB Ready', cls: 'bg-cyan-500/20 text-cyan-200 border-cyan-400/40' };
  }
  switch (item.song.status) {
    case 'ready':
      return { text: `Drive (${item.song.audioFormat.toUpperCase()})`, cls: 'bg-blue-500/20 text-blue-200 border-blue-400/30' };
    case 'processing_lane1':
      return { text: 'กำลังแยก AI (ด่วน)', cls: 'bg-amber-500/20 text-amber-200 border-amber-400/40 animate-pulse' };
    case 'processing_lane2':
      return { text: 'กำลังแยก (Lane 2)', cls: 'bg-purple-500/20 text-purple-200 border-purple-400/30' };
    case 'failed':
      return { text: 'แยกไม่สำเร็จ', cls: 'bg-rose-500/20 text-rose-200 border-rose-400/30' };
    default:
      return { text: 'รอแยก Stem AI', cls: 'bg-white/10 text-slate-300 border-white/15' };
  }
}

export function QueuePanel({
  playing,
  queued,
  wishlistCount,
  wishlist,
  cachedKeys,
  roomAudioFormat,
  onAddSongClick,
  onPlayItem,
  onPlayNext,
  onMove,
  onRemove,
  onReprocessFormat,
}: QueuePanelProps) {
  return (
    <aside className="flex h-full flex-col rounded-2xl border border-white/10 bg-[#131722]/95 p-4 shadow-2xl">
      {/* Prominent Full-Width Add Song CTA right above the Queue */}
      <button
        type="button"
        onClick={onAddSongClick}
        className="mb-4 flex w-full items-center justify-center gap-2.5 rounded-2xl bg-gradient-to-r from-[#ff5a1f] to-[#ff7a2f] px-4 py-3.5 text-white shadow-lg shadow-[#ff5a1f]/35 ring-1 ring-white/20 transition hover:brightness-110 active:scale-[0.99]"
      >
        <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-black/20">
          <Plus className="h-5 w-5 stroke-[2.5]" />
        </span>
        <span className="text-left">
          <span className="block font-display text-base font-bold leading-tight">
            เพิ่มเพลงเข้าคิว
          </span>
          <span className="block text-[11px] font-medium text-white/90">
            วางลิงก์ YouTube • ค้นหาเพลง • เลือกโหมดคาราโอเกะ
          </span>
        </span>
      </button>

      <div className="mb-3 flex items-center justify-between gap-2 border-b border-white/10 pb-3">
        <div className="flex items-center gap-2">
          <ListMusic className="h-5 w-5 text-[#ff7a2f]" />
          <div>
            <h2 className="font-display text-sm font-bold tracking-wide text-white">
              คิวเพลง ({queued.length})
            </h2>
            <p className="text-[11px] text-slate-400">
              Top 5 = Lane 1 (ด่วน) • ลบคิว = Lane 2 (แอบเก็บคลัง)
            </p>
          </div>
        </div>
      </div>

      {/* Currently Playing Card */}
      {playing && (
        <div className="mb-3 rounded-xl border border-[#ff5a1f]/40 bg-[#ff5a1f]/10 p-3">
          <div className="mb-1 flex items-center justify-between">
            <span className="font-mono-tech text-[10px] font-bold uppercase tracking-wider text-[#ff8c3a]">
              NOW PLAYING
            </span>
            <span className="text-[11px] text-slate-300">ขอโดย {playing.requestedBy}</span>
          </div>
          <p className="truncate text-sm font-bold text-white">{playing.song.title}</p>
          {playing.song.artist && (
            <p className="truncate text-xs text-slate-300">{playing.song.artist}</p>
          )}
        </div>
      )}

      {/* Active Queue List */}
      <div className="studio-scroll flex-1 space-y-2 overflow-y-auto pr-1">
        {queued.length === 0 ? (
          <div className="rounded-xl border border-dashed border-white/10 p-6 text-center text-xs text-slate-400">
            ยังไม่มีเพลงในคิว กด &quot;เพิ่มเพลง&quot; หรือให้เพื่อนสแกน QR เข้ามาช่วยกดคิวได้เลย!
          </div>
        ) : (
          queued.map((item, idx) => {
            const inIdb = cachedKeys.has(item.song.canonicalKey);
            const badge = statusBadge(item, inIdb);
            const formatDiffers =
              item.mode === 'stem_ai' &&
              item.song.status === 'ready' &&
              item.song.audioFormat !== roomAudioFormat;

            return (
              <div
                key={item.id}
                className="rounded-xl border border-white/10 bg-[#181e2d] p-3 transition hover:border-white/20"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="font-mono-tech text-xs font-bold text-slate-400">
                        #{idx + 1}
                      </span>
                      <p className="truncate text-sm font-semibold text-white">
                        {item.song.title}
                      </p>
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-1.5">
                      {item.song.artist && (
                        <span className="truncate text-[11px] text-slate-400">
                          {item.song.artist}
                        </span>
                      )}
                      <span className="text-[11px] text-slate-500">• {item.requestedBy}</span>
                      <span
                        className={`rounded-full border px-2 py-0.5 font-mono-tech text-[10px] font-semibold ${badge.cls}`}
                      >
                        {badge.text}
                      </span>
                    </div>
                  </div>
                </div>

                {/* Action Row */}
                <div className="mt-2.5 flex flex-wrap items-center justify-between gap-1.5 border-t border-white/5 pt-2">
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => onPlayItem(item.id)}
                      className="inline-flex items-center gap-1 rounded-lg bg-[#ff5a1f]/20 px-2 py-1 text-[11px] font-semibold text-[#ff8c3a] hover:bg-[#ff5a1f]/30"
                      title="เล่นเพลงนี้เลย"
                    >
                      <Play className="h-3 w-3" />
                      เล่นเลย
                    </button>
                    {idx > 0 && (
                      <button
                        type="button"
                        onClick={() => onPlayNext(item.id)}
                        className="inline-flex items-center gap-1 rounded-lg bg-cyan-500/15 px-2 py-1 text-[11px] font-semibold text-cyan-200 hover:bg-cyan-500/25"
                        title="ลัดคิวไปเล่นต่อจากเพลงปัจจุบันทันที"
                      >
                        <ChevronUpCircle className="h-3 w-3" />
                        ลัดคิว
                      </button>
                    )}
                    {formatDiffers && (
                      <button
                        type="button"
                        onClick={() => onReprocessFormat(item.id)}
                        className="inline-flex items-center gap-1 rounded-lg bg-amber-500/15 px-2 py-1 text-[11px] font-semibold text-amber-200 hover:bg-amber-500/25"
                        title={`สร้างไฟล์เพิ่มในรูปแบบ ${roomAudioFormat.toUpperCase()} (เก็บของเดิมไว้ด้วย)`}
                      >
                        <RefreshCw className="h-3 w-3" />
                        + สร้าง ({roomAudioFormat.toUpperCase()})
                      </button>
                    )}
                  </div>

                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      disabled={idx === 0}
                      onClick={() => onMove(item.id, 'move_up')}
                      className="rounded-lg bg-white/5 p-1 text-slate-300 hover:bg-white/10 disabled:opacity-30"
                      aria-label="เลื่อนขึ้น"
                    >
                      <ArrowUp className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      disabled={idx === queued.length - 1}
                      onClick={() => onMove(item.id, 'move_down')}
                      className="rounded-lg bg-white/5 p-1 text-slate-300 hover:bg-white/10 disabled:opacity-30"
                      aria-label="เลื่อนลง"
                    >
                      <ArrowDown className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => onRemove(item.id)}
                      className="rounded-lg bg-rose-500/10 p-1 text-rose-300 hover:bg-rose-500/25"
                      aria-label="ลบจากคิว (ย้ายไป Lane 2 แอบเก็บคลัง)"
                      title="ลบจากคิว (ระบบจะย้ายไป Lane 2 ให้คอมที่บ้านแอบแยกเก็บเผื่อเรียกใหม่)"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* Lane 2 Background Wishlist Summary */}
      <details className="mt-3 rounded-xl border border-white/10 bg-black/25 p-2.5 text-xs">
        <summary className="flex cursor-pointer items-center justify-between font-medium text-slate-300">
          <span className="inline-flex items-center gap-1.5">
            <HardDrive className="h-3.5 w-3.5 text-purple-300" />
            Lane 2 คลังแอบประมวลผล (คอมบ้านว่าง)
          </span>
          <span className="rounded-full bg-purple-500/20 px-2 py-0.5 font-mono-tech text-[10px] text-purple-200">
            {wishlistCount} เพลง
          </span>
        </summary>
        <p className="mt-2 text-[11px] text-slate-400">
          เพลงที่เพื่อนลบออกจากคิวจะมาอยู่ที่นี่ให้การ์ดจอคอมที่บ้านแอบแยกเก็บลง Google Drive 5TB
          (ไม่ส่งขึ้น Cloud GPU)
        </p>
        {wishlist.length > 0 && (
          <ul className="mt-2 max-h-28 space-y-1 overflow-y-auto text-[11px] text-slate-300">
            {wishlist.map((w) => (
              <li key={w.id} className="flex items-center justify-between gap-2 truncate">
                <span className="truncate">• {w.song.title}</span>
                <span className="font-mono-tech text-[10px] text-slate-400">{w.song.status}</span>
              </li>
            ))}
          </ul>
        )}
      </details>
    </aside>
  );
}
