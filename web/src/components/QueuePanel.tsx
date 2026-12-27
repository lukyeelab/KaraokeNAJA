'use client';

import { memo, useEffect, useId, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  ChevronUpCircle,
  HardDrive,
  Music2,
  Play,
  Plus,
  RefreshCw,
  Trash2,
  Volume2,
} from 'lucide-react';
import { findActiveLyric } from '@/lib/lrc-parser';
import type { PlaybackClockStore } from '@/lib/audio/playback-clock-store';
import type { AudioFormat, QueueItem, SyncedLine } from '@/lib/types';

interface QueuePanelProps {
  playing: QueueItem | null;
  queued: QueueItem[];
  wishlistCount: number;
  wishlist: QueueItem[];
  cachedKeys: Set<string>;
  prefetchingKey?: string | null;
  preloadedReadyKey?: string | null;
  roomAudioFormat: AudioFormat;
  lyrics: SyncedLine[];
  clockStore: PlaybackClockStore;
  syncOffsetMs: number;
  isPlaying: boolean;
  onAddSongClick: () => void;
  onPlayItem: (queueItemId: string) => void;
  onPlayNext: (queueItemId: string) => void;
  onMove: (queueItemId: string, dir: 'move_up' | 'move_down') => void;
  onRemove: (queueItemId: string) => void;
  onReprocessFormat: (queueItemId: string) => void;
  onSeekToTime?: (sec: number) => void;
}

type SideTab = 'up_next' | 'lyrics' | 'wishlist';

function formatClock(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return '';
  const total = Math.floor(sec);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function statusMeta(
  item: QueueItem,
  inIndexedDb: boolean,
  isPrefetching: boolean,
  isPreloadedRam: boolean
) {
  if (item.id.startsWith('opt_')) {
    return { text: 'กำลังเพิ่มเข้าคิว...', dot: 'bg-[#ff7a2f] animate-pulse', cls: 'text-[#ff8c52]' };
  }
  if (item.mode === 'karaoke_direct') {
    return { text: 'Direct', dot: 'bg-emerald-400', cls: 'text-emerald-300' };
  }
  if (isPreloadedRam) {
    return { text: 'พร้อมเล่นไร้สะดุด ⚡', dot: 'bg-cyan-400', cls: 'text-cyan-300' };
  }
  if (isPrefetching) {
    return { text: 'กำลังโหลด FLAC รอ...', dot: 'bg-sky-400 animate-pulse', cls: 'text-sky-300' };
  }
  if (inIndexedDb) {
    return { text: 'พร้อมร้อง (แคช)', dot: 'bg-cyan-400', cls: 'text-cyan-300' };
  }
  switch (item.song.status) {
    case 'ready':
      return {
        text: `พร้อมร้อง (${item.song.audioFormat.toUpperCase()})`,
        dot: 'bg-emerald-400',
        cls: 'text-emerald-300',
      };
    case 'processing_lane1':
      return { text: 'กำลังแยก AI...', dot: 'bg-amber-400 animate-pulse', cls: 'text-amber-300' };
    case 'processing_lane2':
      return { text: 'กำลังเตรียมไฟล์...', dot: 'bg-purple-400 animate-pulse', cls: 'text-purple-300' };
    case 'failed':
      return { text: 'แยกไม่สำเร็จ', dot: 'bg-rose-400', cls: 'text-rose-300' };
    default:
      return { text: 'รอแยก AI', dot: 'bg-slate-400', cls: 'text-slate-400' };
  }
}

interface SideLyricsTabProps {
  lyrics: SyncedLine[];
  clockStore: PlaybackClockStore;
  syncOffsetMs: number;
  isPlaying: boolean;
  onSeekToTime?: (sec: number) => void;
}

const SideLyricsTab = memo(function SideLyricsTab({
  lyrics,
  clockStore,
  syncOffsetMs,
  isPlaying,
  onSeekToTime,
}: SideLyricsTabProps) {
  const activeLyricRef = useRef<HTMLButtonElement | null>(null);
  const [activeIndex, setActiveIndex] = useState<number>(() => {
    const snap = clockStore.getSnapshot();
    return findActiveLyric(lyrics, snap.currentTimeSec, syncOffsetMs).activeIndex;
  });

  useEffect(() => {
    const compute = (sec: number) => {
      const idx = findActiveLyric(lyrics, sec, syncOffsetMs).activeIndex;
      setActiveIndex((prev) => (prev === idx ? prev : idx));
    };

    compute(clockStore.getSnapshot().currentTimeSec);
    return clockStore.subscribeSecond((wholeSec) => {
      compute(wholeSec);
    });
  }, [clockStore, lyrics, syncOffsetMs]);

  useEffect(() => {
    if (!isPlaying || activeIndex < 0) return;
    activeLyricRef.current?.scrollIntoView({
      behavior: 'smooth',
      block: 'nearest',
    });
  }, [isPlaying, activeIndex]);

  return (
    <div className="studio-scroll flex-1 space-y-1 overflow-y-auto px-4 py-4">
      {lyrics.length === 0 ? (
        <div className="py-12 text-center">
          <p className="text-sm font-medium text-slate-300">ยังไม่มีเนื้อเพลงซิงค์สำหรับเพลงนี้</p>
          <p className="mt-1 text-xs text-slate-400">
            รอแยก 4 แทร็กเสร็จ หรือกดปุ่ม &quot;ซิงค์เนื้อ → AI จับซับคอนเสิร์ต&quot; ด้านล่าง
          </p>
        </div>
      ) : (
        lyrics.map((line, idx) => {
          const isCurrent = idx === activeIndex;
          const isPast = activeIndex >= 0 && idx < activeIndex;
          return (
            <button
              key={`${line.start}-${idx}`}
              ref={isCurrent ? activeLyricRef : null}
              type="button"
              onClick={() => onSeekToTime?.(Math.max(0, line.start - syncOffsetMs / 1000))}
              className={`block min-h-[40px] w-full rounded-lg px-3 py-2 text-left text-sm leading-relaxed transition hover:bg-white/6 ${
                isCurrent
                  ? 'bg-white/8 font-bold text-[#ff8c3a]'
                  : isPast
                    ? 'text-slate-500'
                    : 'text-slate-200'
              }`}
            >
              {line.text}
            </button>
          );
        })
      )}
    </div>
  );
});

export const QueuePanel = memo(function QueuePanel({
  playing,
  queued,
  wishlistCount,
  wishlist,
  cachedKeys,
  prefetchingKey = null,
  preloadedReadyKey = null,
  roomAudioFormat,
  lyrics,
  clockStore,
  syncOffsetMs,
  isPlaying,
  onAddSongClick,
  onPlayItem,
  onPlayNext,
  onMove,
  onRemove,
  onReprocessFormat,
  onSeekToTime,
}: QueuePanelProps) {
  const baseId = useId();
  const [activeTab, setActiveTab] = useState<SideTab>('up_next');

  const tabUpNextId = `${baseId}-tab-up-next`;
  const tabLyricsId = `${baseId}-tab-lyrics`;
  const tabWishlistId = `${baseId}-tab-wishlist`;

  return (
    <aside className="flex h-full min-h-[460px] flex-col overflow-hidden rounded-2xl border border-white/10 bg-[#12141c]">
      {/* YouTube Music–Style Single-Row Accessible Tabs */}
      <div
        role="tablist"
        aria-label="แผงคิวเพลงและเนื้อเพลง"
        className="flex shrink-0 items-center border-b border-white/10 px-2"
      >
        <button
          id={tabUpNextId}
          type="button"
          role="tab"
          aria-selected={activeTab === 'up_next'}
          onClick={() => setActiveTab('up_next')}
          className="ytm-tab flex-1 px-3 py-3.5 text-center text-sm font-semibold text-slate-400 hover:text-slate-200"
        >
          ถัดไป ({queued.length})
        </button>
        <button
          id={tabLyricsId}
          type="button"
          role="tab"
          aria-selected={activeTab === 'lyrics'}
          onClick={() => setActiveTab('lyrics')}
          className="ytm-tab flex-1 px-3 py-3.5 text-center text-sm font-semibold text-slate-400 hover:text-slate-200"
        >
          เนื้อเพลง
        </button>
        <button
          id={tabWishlistId}
          type="button"
          role="tab"
          aria-selected={activeTab === 'wishlist'}
          onClick={() => setActiveTab('wishlist')}
          className="ytm-tab flex-1 px-3 py-3.5 text-center text-sm font-semibold text-slate-400 hover:text-slate-200"
        >
          พักไว้ ({wishlistCount})
        </button>
      </div>

      {/* TAB 1: UP NEXT QUEUE (YouTube Music Clean Track Rows) */}
      <div
        role="tabpanel"
        aria-labelledby={tabUpNextId}
        hidden={activeTab !== 'up_next'}
        className={activeTab === 'up_next' ? 'flex min-h-0 flex-1 flex-col' : undefined}
      >
        {/* Compact Balanced Header Row with Crisp "+ เพิ่มเพลง" Pill */}
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-white/8 px-4 py-3">
          <p className="text-xs font-medium text-slate-400">
            {playing ? `กำลังเล่น 1 • รอคิว ${queued.length} เพลง` : `รอคิว ${queued.length} เพลง`}
          </p>
          <button
            type="button"
            onClick={onAddSongClick}
            className="inline-flex items-center gap-1.5 rounded-full bg-[#ff5a1f] px-3.5 py-1.5 text-xs font-semibold text-white transition hover:bg-[#ff6d38] active:scale-[0.98]"
          >
            <Plus className="h-3.5 w-3.5 stroke-[2.5]" />
            เพิ่มเพลง
          </button>
        </div>

        {/* Track List */}
        <div className="studio-scroll flex-1 space-y-1 overflow-y-auto p-2">
          {/* Currently Playing Row */}
          {playing && (
            <div className="flex items-center gap-3 rounded-xl bg-[#1a1d27] px-3 py-2.5">
              <div className="relative h-10 w-14 shrink-0 overflow-hidden rounded-md bg-black">
                {playing.song.thumbnailUrl ? (
                  /* eslint-disable-next-line @next/next/no-img-element */
                  <img
                    src={playing.song.thumbnailUrl}
                    alt={playing.song.title}
                    className="h-full w-full object-cover opacity-75"
                  />
                ) : (
                  <div className="flex h-full w-full items-center justify-center bg-white/8 text-slate-400">
                    <Music2 className="h-4 w-4" />
                  </div>
                )}
                <span className="absolute inset-0 flex items-center justify-center bg-black/40 text-[#ff7a2f]">
                  <Volume2 className="h-4 w-4" />
                </span>
              </div>

              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-semibold text-white">{playing.song.title}</p>
                <p className="truncate text-xs text-slate-400">
                  {playing.song.artist || 'ไม่ระบุศิลปิน'} • ขอโดย {playing.requestedBy}
                </p>
              </div>

              <span className="shrink-0 font-mono-tech text-xs text-slate-400 tabular-nums">
                {formatClock(playing.song.durationSec) || 'กำลังเล่น'}
              </span>
            </div>
          )}

          {/* Queued Items */}
          {queued.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-3 px-6 py-12 text-center">
              <p className="text-sm font-medium text-slate-300">ยังไม่มีเพลงถัดไปในคิว</p>
              <p className="text-xs text-slate-400">
                เลือกจากคลังเพลงที่แยกแทร็กไว้แล้ว หรือค้นหาจาก YouTube ได้เลย
              </p>
              <button
                type="button"
                onClick={onAddSongClick}
                className="inline-flex items-center gap-1.5 rounded-full border border-white/15 bg-white/8 px-4 py-2 text-xs font-semibold text-white transition hover:bg-white/15"
              >
                <Plus className="h-3.5 w-3.5" />
                เพิ่มเพลงเข้าคิว
              </button>
            </div>
          ) : (
            queued.map((item, idx) => {
              const isOptimistic = item.id.startsWith('opt_');
              const inIdb = cachedKeys.has(item.song.canonicalKey);
              const isPrefetching = prefetchingKey === item.song.canonicalKey;
              const isPreloadedRam = preloadedReadyKey === item.song.canonicalKey;
              const status = statusMeta(item, inIdb, isPrefetching, isPreloadedRam);
              const dur = formatClock(item.song.durationSec);
              const formatDiffers =
                !isOptimistic &&
                item.mode === 'stem_ai' &&
                item.song.status === 'ready' &&
                item.song.audioFormat !== roomAudioFormat;

              return (
                <div
                  key={item.id}
                  className="group flex items-center gap-2.5 rounded-xl px-2.5 py-2 transition hover:bg-white/[0.04]"
                >
                  {/* Thumbnail with 1-Click Play Overlay (YouTube Music style!) */}
                  <button
                    type="button"
                    disabled={isOptimistic}
                    onClick={() => onPlayItem(item.id)}
                    title={isOptimistic ? 'กำลังบันทึกเข้าคิว...' : `เล่น "${item.song.title}" ทันที`}
                    aria-label={`เล่น ${item.song.title} ทันที`}
                    className="relative h-10 min-h-[40px] w-14 min-w-[56px] shrink-0 overflow-hidden rounded-md bg-black focus-visible:outline-2 focus-visible:outline-[#ff5a1f] disabled:cursor-wait"
                  >
                    {item.song.thumbnailUrl ? (
                      /* eslint-disable-next-line @next/next/no-img-element */
                      <img
                        src={item.song.thumbnailUrl}
                        alt={item.song.title}
                        loading="lazy"
                        decoding="async"
                        className="h-full w-full object-cover transition group-hover:opacity-60"
                      />
                    ) : (
                      <div className="flex h-full w-full items-center justify-center bg-white/8 text-slate-500">
                        <Music2 className="h-4 w-4" />
                      </div>
                    )}
                    <span className="absolute inset-0 flex items-center justify-center bg-black/45 text-white opacity-85 transition group-hover:bg-black/60 group-hover:opacity-100">
                      <Play className="ml-0.5 h-4 w-4 fill-current" />
                    </span>
                  </button>

                  {/* Crisp Readable Title + Artist/Status */}
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        disabled={isOptimistic}
                        onClick={() => onPlayItem(item.id)}
                        className="min-w-0 truncate text-left text-sm font-medium text-white hover:text-[#ff8c3a] disabled:cursor-wait"
                      >
                        {item.song.title}
                      </button>
                      {item.isPriorityJump && (
                        <span className="shrink-0 rounded bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-bold text-amber-300">
                          ลัดคิว
                        </span>
                      )}
                    </div>
                    <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-slate-400">
                      <span className="truncate max-w-[140px]">
                        {item.song.artist || item.requestedBy}
                      </span>
                      <span className="inline-flex items-center gap-1">
                        <span className={`h-1.5 w-1.5 rounded-full ${status.dot}`} />
                        <span className={status.cls}>{status.text}</span>
                      </span>
                    </div>
                  </div>

                  {/* Touch-Friendly Right Actions + Duration */}
                  <div className="flex shrink-0 items-center gap-0.5">
                    {dur && (
                      <span className="mr-1 hidden font-mono-tech text-xs text-slate-400 tabular-nums sm:inline">
                        {dur}
                      </span>
                    )}
                    {idx > 0 && !isOptimistic && (
                      <button
                        type="button"
                        onClick={() => onPlayNext(item.id)}
                        title="ลัดคิวขึ้นเป็นเพลงถัดไป"
                        aria-label="ลัดคิว"
                        className="flex min-h-[40px] min-w-[40px] items-center justify-center rounded-md text-cyan-300 transition hover:bg-white/10 active:scale-95 [@media(pointer:fine)]:min-h-[32px] [@media(pointer:fine)]:min-w-[32px]"
                      >
                        <ChevronUpCircle className="h-4 w-4" />
                      </button>
                    )}
                    {formatDiffers && (
                      <button
                        type="button"
                        onClick={() => onReprocessFormat(item.id)}
                        title={`สร้างไฟล์เพิ่มในรูปแบบ ${roomAudioFormat.toUpperCase()}`}
                        aria-label="สร้างฟอร์แมตเพิ่ม"
                        className="flex min-h-[40px] min-w-[40px] items-center justify-center rounded-md text-amber-300 transition hover:bg-white/10 active:scale-95 [@media(pointer:fine)]:min-h-[32px] [@media(pointer:fine)]:min-w-[32px]"
                      >
                        <RefreshCw className="h-3.5 w-3.5" />
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={isOptimistic || idx === 0}
                      onClick={() => onMove(item.id, 'move_up')}
                      aria-label="เลื่อนขึ้น"
                      className="flex min-h-[40px] min-w-[40px] items-center justify-center rounded-md text-slate-400 transition hover:bg-white/10 hover:text-white active:scale-95 disabled:opacity-25 [@media(pointer:fine)]:min-h-[32px] [@media(pointer:fine)]:min-w-[32px]"
                    >
                      <ArrowUp className="h-4 w-4 [@media(pointer:fine)]:h-3.5 [@media(pointer:fine)]:w-3.5" />
                    </button>
                    <button
                      type="button"
                      disabled={isOptimistic || idx === queued.length - 1}
                      onClick={() => onMove(item.id, 'move_down')}
                      aria-label="เลื่อนลง"
                      className="flex min-h-[40px] min-w-[40px] items-center justify-center rounded-md text-slate-400 transition hover:bg-white/10 hover:text-white active:scale-95 disabled:opacity-25 [@media(pointer:fine)]:min-h-[32px] [@media(pointer:fine)]:min-w-[32px]"
                    >
                      <ArrowDown className="h-4 w-4 [@media(pointer:fine)]:h-3.5 [@media(pointer:fine)]:w-3.5" />
                    </button>
                    <button
                      type="button"
                      disabled={isOptimistic}
                      onClick={() => onRemove(item.id)}
                      title="ลบจากคิว (คอมที่บ้านจะยังแอบแยกเก็บเผื่อเรียกใหม่)"
                      aria-label="ลบจากคิว"
                      className="flex min-h-[40px] min-w-[40px] items-center justify-center rounded-md text-slate-400 transition hover:bg-rose-500/15 hover:text-rose-300 active:scale-95 disabled:opacity-25 [@media(pointer:fine)]:min-h-[32px] [@media(pointer:fine)]:min-w-[32px]"
                    >
                      <Trash2 className="h-4 w-4 [@media(pointer:fine)]:h-3.5 [@media(pointer:fine)]:w-3.5" />
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>

      {/* TAB 2: FULL SYNCED LYRICS SHEET (Mounted ONLY when activeTab === 'lyrics'!) */}
      {activeTab === 'lyrics' && (
        <div
          role="tabpanel"
          aria-labelledby={tabLyricsId}
          className="flex min-h-0 flex-1 flex-col"
        >
          <SideLyricsTab
            lyrics={lyrics}
            clockStore={clockStore}
            syncOffsetMs={syncOffsetMs}
            isPlaying={isPlaying}
            onSeekToTime={onSeekToTime}
          />
        </div>
      )}

      {/* TAB 3: LANE 2 BACKGROUND WISHLIST */}
      {activeTab === 'wishlist' && (
        <div
          role="tabpanel"
          aria-labelledby={tabWishlistId}
          className="flex min-h-0 flex-1 flex-col"
        >
          <div className="border-b border-white/8 px-4 py-3 text-xs text-slate-400">
            เพลงที่ลบออกจากคิวจะถูกเก็บไว้ตรงนี้ เพื่อให้การ์ดจอคอมที่บ้านแอบแยกเก็บลง Google Drive 5TB ยามว่าง
          </div>
          <div className="studio-scroll flex-1 space-y-1 overflow-y-auto p-2">
            {wishlist.length === 0 ? (
              <div className="flex flex-col items-center justify-center gap-2 px-6 py-12 text-center text-xs text-slate-400">
                <HardDrive className="h-6 w-6 text-slate-500" />
                <p>ยังไม่มีเพลงที่พักไว้ในคิวพื้นหลัง</p>
              </div>
            ) : (
              wishlist.map((w) => (
                <div key={w.id} className="flex items-center justify-between gap-3 rounded-xl px-3 py-2.5 hover:bg-white/[0.03]">
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium text-slate-200">{w.song.title}</p>
                    <p className="truncate text-xs text-slate-400">
                      {w.song.artist || 'ไม่ระบุศิลปิน'}
                    </p>
                  </div>
                  <span className="shrink-0 rounded-md bg-white/8 px-2 py-0.5 font-mono-tech text-xs text-slate-300">
                    {w.song.status}
                  </span>
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </aside>
  );
});
