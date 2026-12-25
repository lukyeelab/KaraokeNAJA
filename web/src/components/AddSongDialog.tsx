'use client';

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  ArrowLeftRight,
  CheckCircle2,
  ChevronDown,
  Loader2,
  Plus,
  Search,
  Sparkles,
  User,
  X,
  Youtube,
} from 'lucide-react';
import type { AudioFormat, QueueMode, SlimQueueSong } from '@/lib/types';
import type { YouTubeSearchItem } from '@/lib/youtube-search';

interface AddSongDialogProps {
  open: boolean;
  defaultAudioFormat: AudioFormat;
  defaultReplaceExisting: boolean;
  onClose: () => void;
  onSubmitSong: (payload: {
    sourceInput: string;
    title?: string;
    artist?: string;
    durationSec?: number;
    requestedBy?: string;
    modeOverride: QueueMode;
    audioFormatOverride: AudioFormat;
    replaceExisting: boolean;
    playNext: boolean;
  }) => Promise<void>;
}

interface SearchApiResponse {
  query: string;
  limit: number;
  hasMore: boolean;
  youtubeProbe: YouTubeSearchItem | null;
  cached: SlimQueueSong[];
  youtubeResults: YouTubeSearchItem[];
}

interface LibraryApiResponse {
  songs: SlimQueueSong[];
  total: number;
  limit: number;
  offset: number;
  hasMore: boolean;
}

function formatDurationClock(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return '';
  const total = Math.floor(sec);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function AddSongDialog({
  open,
  defaultAudioFormat,
  defaultReplaceExisting,
  onClose,
  onSubmitSong,
}: AddSongDialogProps) {
  const titleId = useId();
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const searchAbortRef = useRef<AbortController | null>(null);

  const [query, setQuery] = useState('');
  const [resultLimit, setResultLimit] = useState(8);
  const [hasMore, setHasMore] = useState(false);

  const [selectedSourceUrl, setSelectedSourceUrl] = useState('');
  const [selectedThumb, setSelectedThumb] = useState<string | null>(null);
  const [selectedDurationSec, setSelectedDurationSec] = useState<number>(0);
  const [title, setTitle] = useState('');
  const [artist, setArtist] = useState('');
  const [requestedBy, setRequestedBy] = useState('Host');
  const [mode, setMode] = useState<QueueMode>('stem_ai');
  const [audioFormat, setAudioFormat] = useState<AudioFormat>(defaultAudioFormat);
  const [createAdditionalFormat, setCreateAdditionalFormat] = useState(defaultReplaceExisting);
  const [playNext, setPlayNext] = useState(false);

  const [searching, setSearching] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [quickAddingId, setQuickAddingId] = useState<string | null>(null);
  const [cachedResults, setCachedResults] = useState<SlimQueueSong[]>([]);
  const [youtubeResults, setYoutubeResults] = useState<YouTubeSearchItem[]>([]);
  const [selectedInfo, setSelectedInfo] = useState<YouTubeSearchItem | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Ready Songs Library shown upfront immediately when modal opens
  const [readyLibrary, setReadyLibrary] = useState<SlimQueueSong[]>([]);
  const [readyTotal, setReadyTotal] = useState(0);
  const [readyHasMore, setReadyHasMore] = useState(false);
  const [loadingLibrary, setLoadingLibrary] = useState(false);
  const [loadingMoreLibrary, setLoadingMoreLibrary] = useState(false);

  const loadReadyLibrary = useCallback(async (offset = 0, append = false) => {
    if (append) setLoadingMoreLibrary(true);
    else setLoadingLibrary(true);
    try {
      const res = await fetch(`/api/songs/library?limit=12&offset=${offset}`);
      if (!res.ok) return;
      const data = (await res.json()) as LibraryApiResponse;
      setReadyLibrary((prev) => {
        if (!append) return data.songs || [];
        const seen = new Set(prev.map((s) => s.id));
        const merged = [...prev];
        for (const item of data.songs || []) {
          if (!seen.has(item.id)) merged.push(item);
        }
        return merged;
      });
      setReadyTotal(data.total || 0);
      setReadyHasMore(Boolean(data.hasMore));
    } catch {
      // ignore transient network errors
    } finally {
      setLoadingLibrary(false);
      setLoadingMoreLibrary(false);
    }
  }, []);

  useEffect(() => {
    if (open) {
      void loadReadyLibrary(0, false);
    }
  }, [open, loadReadyLibrary]);

  useEffect(() => {
    setAudioFormat(defaultAudioFormat);
    setCreateAdditionalFormat(defaultReplaceExisting);
  }, [defaultAudioFormat, defaultReplaceExisting]);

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
      onClose();
    };
    dialog.addEventListener('close', handleClose);

    // Safari fallback for light-dismiss when `closedBy` is unsupported
    let pressedOutside = false;
    const isOutside = (e: PointerEvent) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    const onPointerDown = (e: PointerEvent) => {
      if (!('closedBy' in HTMLDialogElement.prototype)) {
        pressedOutside = isOutside(e);
      }
    };
    const onPointerUp = (e: PointerEvent) => {
      if (!('closedBy' in HTMLDialogElement.prototype) && pressedOutside && isOutside(e)) {
        dialog.close();
      }
    };

    dialog.addEventListener('pointerdown', onPointerDown);
    dialog.addEventListener('pointerup', onPointerUp);
    return () => {
      dialog.removeEventListener('close', handleClose);
      dialog.removeEventListener('pointerdown', onPointerDown);
      dialog.removeEventListener('pointerup', onPointerUp);
    };
  }, [onClose]);

  const applySelectedYouTube = useCallback((item: YouTubeSearchItem) => {
    setSelectedInfo(item);
    setSelectedSourceUrl(item.sourceUrl);
    setSelectedThumb(item.thumbnailUrl);
    setSelectedDurationSec(item.durationSec);
    setTitle(item.title);
    setArtist(item.artist);
    setMode(item.isKaraokeDirect ? 'karaoke_direct' : 'stem_ai');
  }, []);

  const runSearch = useCallback(
    async (rawQuery: string, limit = 8, isMore = false) => {
      const q = rawQuery.trim();
      if (q.length < 2) {
        setYoutubeResults([]);
        setCachedResults([]);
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
        const res = await fetch(
          `/api/search?q=${encodeURIComponent(q)}&limit=${limit}`,
          { signal: ctrl.signal }
        );
        if (!res.ok) throw new Error('ค้นหาไม่สำเร็จ');
        const data = (await res.json()) as SearchApiResponse;
        setCachedResults(data.cached || []);
        setYoutubeResults(data.youtubeResults || []);
        setHasMore(Boolean(data.hasMore));
        setResultLimit(limit);
        if (data.youtubeProbe) {
          applySelectedYouTube(data.youtubeProbe);
        }
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        setError('ค้นหา YouTube ไม่สำเร็จ กรุณาลองอีกครั้ง');
      } finally {
        if (!ctrl.signal.aborted) {
          setSearching(false);
          setLoadingMore(false);
        }
      }
    },
    [applySelectedYouTube]
  );

  // Debounced YouTube + Cache live search as user types
  useEffect(() => {
    if (!open) return;
    const trimmed = query.trim();
    if (trimmed.length < 2) {
      setYoutubeResults([]);
      setCachedResults([]);
      setHasMore(false);
      return;
    }
    const timer = setTimeout(() => {
      void runSearch(trimmed, 8, false);
    }, 450);
    return () => clearTimeout(timer);
  }, [query, open, runSearch]);

  const resetForm = () => {
    setQuery('');
    setResultLimit(8);
    setHasMore(false);
    setSelectedSourceUrl('');
    setSelectedThumb(null);
    setSelectedDurationSec(0);
    setTitle('');
    setArtist('');
    setSelectedInfo(null);
    setYoutubeResults([]);
    setCachedResults([]);
    setPlayNext(false);
    setError(null);
  };

  const handleQuickAddYouTube = async (item: YouTubeSearchItem) => {
    setQuickAddingId(item.youtubeId);
    setError(null);
    try {
      await onSubmitSong({
        sourceInput: item.sourceUrl,
        title: item.title,
        artist: item.artist,
        durationSec: item.durationSec || undefined,
        requestedBy: requestedBy.trim() || 'Host',
        modeOverride: item.isKaraokeDirect ? 'karaoke_direct' : 'stem_ai',
        audioFormatOverride: audioFormat,
        replaceExisting: createAdditionalFormat,
        playNext,
      });
      resetForm();
      dialogRef.current?.close();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'เพิ่มเพลงไม่สำเร็จ');
    } finally {
      setQuickAddingId(null);
    }
  };

  const handleQuickAddCached = async (song: SlimQueueSong) => {
    setQuickAddingId(song.id);
    setError(null);
    try {
      await onSubmitSong({
        sourceInput: song.youtubeId
          ? `https://www.youtube.com/watch?v=${song.youtubeId}`
          : song.title,
        title: song.title,
        artist: song.artist,
        durationSec: song.durationSec || undefined,
        requestedBy: requestedBy.trim() || 'Host',
        modeOverride: song.isKaraokeDirect ? 'karaoke_direct' : 'stem_ai',
        audioFormatOverride: audioFormat,
        replaceExisting: createAdditionalFormat,
        playNext,
      });
      resetForm();
      dialogRef.current?.close();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'เพิ่มเพลงไม่สำเร็จ');
    } finally {
      setQuickAddingId(null);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const finalSource = selectedSourceUrl || query.trim() || title.trim();
    if (!finalSource) {
      setError('กรุณาพิมพ์ค้นหาชื่อเพลง หรือวางลิงก์ YouTube');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await onSubmitSong({
        sourceInput: finalSource,
        title: title.trim() || undefined,
        artist: artist.trim() || undefined,
        durationSec: selectedDurationSec || undefined,
        requestedBy: requestedBy.trim() || 'Host',
        modeOverride: mode,
        audioFormatOverride: audioFormat,
        replaceExisting: createAdditionalFormat,
        playNext,
      });
      resetForm();
      dialogRef.current?.close();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'เพิ่มเพลงไม่สำเร็จ');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      {...({ closedby: 'any' } as Record<string, string>)}
      className="studio-dialog !w-[min(96vw,78rem)] !max-w-[min(96vw,78rem)] h-[90vh] flex-col overflow-hidden open:flex"
    >
      {/* Top Header with Title on Left + Requester Name on Top-Right */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-white/10 px-5 py-3.5">
        <h1 id={titleId} className="inline-flex items-center gap-2 font-display text-lg font-bold text-white">
          <Youtube className="h-5 w-5 text-[#ff5a1f]" />
          ค้นหาเพลงจาก YouTube &amp; คลังเพลง
        </h1>

        <div className="flex items-center gap-2.5">
          <label
            htmlFor="add-song-by-top"
            className="inline-flex items-center gap-1.5 rounded-xl border border-white/15 bg-black/40 px-2.5 py-1.5 text-xs text-slate-300"
          >
            <User className="h-3.5 w-3.5 text-[#ff8c3a]" />
            <span className="hidden sm:inline">ผู้ขอ:</span>
            <input
              id="add-song-by-top"
              type="text"
              value={requestedBy}
              onChange={(e) => setRequestedBy(e.target.value)}
              maxLength={28}
              placeholder="ชื่อผู้ขอ"
              className="w-24 bg-transparent text-xs font-semibold text-white focus:outline-none sm:w-32"
            />
          </label>

          <button
            type="button"
            onClick={() => dialogRef.current?.close()}
            className="rounded-lg p-1.5 text-slate-400 hover:bg-white/10 hover:text-white"
            aria-label="ปิดหน้าต่าง"
          >
            <X className="h-5 w-5" />
          </button>
        </div>
      </div>

      {/* Single unified scrollbar for the entire modal (full height right from open, NO jumping!) */}
      <form onSubmit={handleSubmit} className="studio-scroll flex-1 min-h-0 space-y-5 overflow-y-auto p-5">
        {/* Search Bar */}
        <div>
          <label htmlFor="add-song-source" className="mb-1.5 block text-xs font-semibold text-slate-300">
            พิมพ์ชื่อเพลง / ศิลปิน (ค้นหาเหมือน YouTube อัตโนมัติ) หรือวางลิงก์ YouTube
          </label>
          <div className="flex gap-2">
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
              <input
                id="add-song-source"
                type="text"
                autoFocus
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setSelectedSourceUrl('');
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void runSearch(query, 8, false);
                  }
                }}
                placeholder="เช่น ถ้าเธอรักฉันจริง, ทรงอย่างแบด, หรือวางลิงก์ https://youtu.be/..."
                className="w-full rounded-xl border border-white/15 bg-black/40 py-3 pl-10 pr-3 text-sm text-white placeholder:text-slate-500 focus:border-[#ff5a1f] focus:outline-none"
              />
            </div>
            <button
              type="button"
              onClick={() => void runSearch(query, 8, false)}
              disabled={searching}
              className="inline-flex items-center gap-1.5 rounded-xl bg-[#ff5a1f]/20 px-5 py-2 text-sm font-bold text-[#ff8c3a] ring-1 ring-[#ff5a1f]/40 hover:bg-[#ff5a1f]/30 disabled:opacity-50"
            >
              {searching ? <Loader2 className="h-4 w-4 animate-spin" /> : <Search className="h-4 w-4" />}
              ค้นหา
            </button>
          </div>
        </div>

        {/* Section 0: Ready Songs Library Upfront (when search box is empty) */}
        {query.trim().length < 2 && (
          <div className="space-y-3 rounded-2xl border border-emerald-400/30 bg-emerald-500/8 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <CheckCircle2 className="h-4 w-4 text-emerald-300" />
                <p className="text-xs font-bold text-emerald-200 sm:text-sm">
                  คลังเพลงที่แยก 4 แทร็กพร้อมร้องทันที ({readyTotal} เพลง)
                </p>
              </div>
              <label className="inline-flex cursor-pointer items-center gap-2 rounded-lg border border-white/15 bg-black/35 px-2.5 py-1 text-xs text-slate-200">
                <input
                  type="checkbox"
                  checked={playNext}
                  onChange={(e) => setPlayNext(e.target.checked)}
                  className="h-3.5 w-3.5 accent-[#ff5a1f]"
                />
                ลัดคิว (Play Next)
              </label>
            </div>

            {loadingLibrary && readyLibrary.length === 0 ? (
              <div className="flex items-center justify-center gap-2 py-6 text-xs text-slate-300">
                <Loader2 className="h-4 w-4 animate-spin text-emerald-300" />
                กำลังโหลดคลังเพลงที่แยกแทร็กไว้แล้ว...
              </div>
            ) : readyLibrary.length === 0 ? (
              <p className="py-4 text-center text-xs text-slate-400">
                ยังไม่มีเพลงที่แยกแทร็กไว้ในคลัง — พิมพ์ชื่อเพลงด้านบนเพื่อค้นหาจาก YouTube ได้เลย
              </p>
            ) : (
              <>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                  {readyLibrary.map((s) => {
                    const durText = formatDurationClock(s.durationSec);
                    const coverCount = s.voiceCoverCount ?? 0;
                    return (
                      <article
                        key={s.id}
                        className="flex flex-col overflow-hidden rounded-xl border border-white/10 bg-[#131722] transition hover:border-emerald-400/50"
                      >
                        <div className="relative aspect-video w-full overflow-hidden bg-black">
                          {s.thumbnailUrl ? (
                            /* eslint-disable-next-line @next/next/no-img-element */
                            <img
                              src={s.thumbnailUrl}
                              alt={s.title}
                              className="h-full w-full object-cover"
                            />
                          ) : (
                            <div className="flex h-full w-full items-center justify-center bg-[#0e121b] text-xs text-slate-500">
                              BandBox 4-Stem
                            </div>
                          )}
                          <span className="absolute left-2 top-2 rounded-md bg-emerald-500/95 px-2 py-0.5 font-mono-tech text-xs font-bold text-slate-950">
                            {s.audioFormat.toUpperCase()} พร้อมร้อง
                          </span>
                          {durText && (
                            <span className="absolute bottom-2 right-2 rounded-md bg-black/85 px-2 py-0.5 font-mono-tech text-xs font-bold text-white">
                              {durText}
                            </span>
                          )}
                        </div>

                        <div className="flex flex-1 flex-col justify-between gap-2.5 p-3">
                          <div>
                            <h3 className="line-clamp-2 text-sm font-bold leading-snug text-white">
                              {s.title}
                            </h3>
                            <p className="mt-0.5 truncate text-xs text-slate-400">
                              {s.artist || 'ไม่ระบุศิลปิน'}
                            </p>
                            {(coverCount > 0 || s.lyricsMode === 'concert') && (
                              <div className="mt-2 flex flex-wrap gap-1.5">
                                {coverCount > 0 && (
                                  <span className="rounded-md bg-fuchsia-500/20 px-2 py-0.5 text-xs font-semibold text-fuchsia-200">
                                    AI Voice ×{coverCount}
                                  </span>
                                )}
                                {s.lyricsMode === 'concert' && (
                                  <span className="rounded-md bg-cyan-500/20 px-2 py-0.5 text-xs font-semibold text-cyan-200">
                                    Concert Sync
                                  </span>
                                )}
                              </div>
                            )}
                          </div>

                          <button
                            type="button"
                            disabled={quickAddingId === s.id}
                            onClick={() => void handleQuickAddCached(s)}
                            className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl bg-emerald-500 py-2 text-xs font-bold text-slate-950 transition hover:bg-emerald-400 disabled:opacity-50"
                          >
                            {quickAddingId === s.id ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <Plus className="h-3.5 w-3.5" />
                            )}
                            {playNext ? 'ลัดคิวร้องทันที' : 'เพิ่มเข้าคิวทันที'}
                          </button>
                        </div>
                      </article>
                    );
                  })}
                </div>

                {readyHasMore && (
                  <div className="flex justify-center pt-1">
                    <button
                      type="button"
                      disabled={loadingMoreLibrary}
                      onClick={() => void loadReadyLibrary(readyLibrary.length, true)}
                      className="inline-flex items-center gap-2 rounded-xl border border-emerald-400/35 bg-black/30 px-5 py-2 text-xs font-bold text-emerald-200 transition hover:bg-emerald-500/15 disabled:opacity-50"
                    >
                      {loadingMoreLibrary ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <ChevronDown className="h-4 w-4" />
                      )}
                      {loadingMoreLibrary ? 'กำลังโหลดเพลงเพิ่ม...' : 'ดูเพลงในคลังเพิ่ม'}
                    </button>
                  </div>
                )}
              </>
            )}
          </div>
        )}

        {/* Section 1: Cached Songs in Database FIRST when searching (no inner scrollbar) */}
        {cachedResults.length > 0 && (
          <div className="space-y-2.5 rounded-2xl border border-emerald-400/30 bg-emerald-500/8 p-3.5">
            <p className="inline-flex items-center gap-1.5 text-xs font-bold text-emerald-300">
              <CheckCircle2 className="h-4 w-4" />
              มีในฐานข้อมูลแล้ว ({cachedResults.length} เพลง — ใช้ไฟล์แคชทันที พร้อมเล่น MV!)
            </p>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {cachedResults.map((s) => (
                <div
                  key={s.id}
                  className="flex items-center justify-between gap-2.5 rounded-xl border border-white/10 bg-[#131722] p-2.5"
                >
                  <div className="flex min-w-0 flex-1 items-center gap-2.5">
                    {s.thumbnailUrl && (
                      /* eslint-disable-next-line @next/next/no-img-element */
                      <img
                        src={s.thumbnailUrl}
                        alt={s.title}
                        className="h-12 w-20 shrink-0 rounded-lg object-cover"
                      />
                    )}
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-xs font-bold text-white">{s.title}</p>
                      <p className="truncate text-xs text-slate-400">
                        {s.artist || 'ไม่ระบุศิลปิน'} •{' '}
                        <span className="font-mono-tech text-emerald-300">
                          {s.audioFormat.toUpperCase()}
                        </span>
                        {s.status === 'ready' ? ' • พร้อมร้อง' : ''}
                        {(s.voiceCoverCount ?? 0) > 0 ? ` • AI Voice ×${s.voiceCoverCount}` : ''}
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={quickAddingId === s.id}
                    onClick={() => void handleQuickAddCached(s)}
                    className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-emerald-500 px-3 py-2 text-xs font-bold text-slate-950 hover:bg-emerald-400 disabled:opacity-50"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    เพิ่มเลย
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Section 2: Large YouTube-Style Cards Grid (16:9 full thumbnail + title below, NO inner scroll!) */}
        {(searching || youtubeResults.length > 0) && (
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <p className="text-xs font-bold text-slate-300">
                ผลลัพธ์จาก YouTube ({youtubeResults.length} คลิป)
              </p>
              {searching && (
                <span className="inline-flex items-center gap-1.5 text-xs text-cyan-300">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" /> กำลังค้นหาบน YouTube...
                </span>
              )}
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {youtubeResults.map((item) => {
                const isSelected = selectedInfo?.youtubeId === item.youtubeId;
                const inCache = Boolean(item.cachedSong && item.cachedSong.status === 'ready');

                return (
                  <article
                    key={item.youtubeId}
                    className={`flex flex-col overflow-hidden rounded-2xl border transition ${
                      isSelected
                        ? 'border-[#ff5a1f] bg-[#ff5a1f]/12 ring-1 ring-[#ff5a1f]/50'
                        : 'border-white/10 bg-[#0e121b] hover:border-white/25'
                    }`}
                  >
                    {/* Large Full-Width YouTube 16:9 Thumbnail */}
                    <button
                      type="button"
                      onClick={() => applySelectedYouTube(item)}
                      className="group relative aspect-video w-full overflow-hidden bg-black text-left"
                    >
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img
                        src={item.thumbnailUrl}
                        alt={item.rawTitle}
                        className="h-full w-full object-cover transition duration-200 group-hover:scale-[1.02]"
                      />
                      {item.durationText && (
                        <span className="absolute bottom-2 right-2 rounded-md bg-black/85 px-2 py-0.5 font-mono-tech text-xs font-bold text-white shadow">
                          {item.durationText}
                        </span>
                      )}
                      {inCache ? (
                        <span className="absolute left-2 top-2 rounded-md bg-emerald-500/95 px-2 py-0.5 font-mono-tech text-[11px] font-bold text-slate-950 shadow">
                          มีในคลังแล้ว ({item.cachedSong!.audioFormat.toUpperCase()})
                        </span>
                      ) : item.isKaraokeDirect ? (
                        <span className="absolute left-2 top-2 rounded-md bg-cyan-500/90 px-2 py-0.5 text-[11px] font-bold text-slate-950 shadow">
                          คาราโอเกะ (Direct)
                        </span>
                      ) : null}
                    </button>

                    {/* Title, Channel, Auto-Split Chips & Quick-Add Below Thumbnail */}
                    <div className="flex flex-1 flex-col justify-between gap-3 p-3.5">
                      <div>
                        <h3 className="line-clamp-2 text-sm font-bold leading-snug text-white">
                          {item.rawTitle}
                        </h3>
                        <p className="mt-1 truncate text-xs text-slate-400">
                          {item.channel}
                          {item.viewsText ? ` • ${item.viewsText}` : ''}
                        </p>
                        <div className="mt-2 flex flex-wrap gap-1.5">
                          <span className="rounded-md bg-white/8 px-2 py-0.5 text-[11px] text-slate-200">
                            เพลง: {item.title}
                          </span>
                          {item.artist && (
                            <span className="rounded-md bg-amber-500/15 px-2 py-0.5 text-[11px] text-amber-200">
                              ศิลปิน: {item.artist}
                            </span>
                          )}
                        </div>
                      </div>

                      <div className="flex items-center gap-2 pt-1">
                        <button
                          type="button"
                          onClick={() => applySelectedYouTube(item)}
                          className="flex-1 rounded-xl border border-white/15 bg-white/5 py-2 text-xs font-semibold text-slate-200 hover:bg-white/10"
                        >
                          {isSelected ? 'เลือกอยู่ ✓' : 'เลือกปรับรายละเอียด'}
                        </button>
                        <button
                          type="button"
                          disabled={quickAddingId === item.youtubeId}
                          onClick={() => void handleQuickAddYouTube(item)}
                          className="inline-flex flex-1 items-center justify-center gap-1 rounded-xl bg-[#ff5a1f] py-2 text-xs font-bold text-white shadow hover:bg-[#ff6d38] disabled:opacity-50"
                        >
                          {quickAddingId === item.youtubeId ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <Plus className="h-3.5 w-3.5" />
                          )}
                          เพิ่มเข้าคิวเลย
                        </button>
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>

            {/* Load More (+8 clips) Button */}
            {hasMore && (
              <div className="flex justify-center pt-1">
                <button
                  type="button"
                  disabled={loadingMore}
                  onClick={() => void runSearch(query, Math.min(24, resultLimit + 8), true)}
                  className="inline-flex items-center gap-2 rounded-xl border border-white/15 bg-white/8 px-6 py-2.5 text-xs font-bold text-white transition hover:bg-white/15 disabled:opacity-50"
                >
                  {loadingMore ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <ChevronDown className="h-4 w-4" />
                  )}
                  {loadingMore ? 'กำลังโหลดคลิปเพิ่ม...' : 'ดูคลิปเพิ่มเติม (More +8 คลิป)'}
                </button>
              </div>
            )}
          </div>
        )}

        {/* Selected Video Details & Manual Overrides */}
        <div className="space-y-3 rounded-2xl border border-white/10 bg-black/25 p-4">
          {selectedThumb && selectedSourceUrl && (
            <div className="flex items-center gap-3 rounded-xl border border-cyan-400/35 bg-cyan-500/10 p-2.5 text-xs">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={selectedThumb} alt={title} className="h-12 w-20 rounded-lg object-cover" />
              <div className="min-w-0 flex-1">
                <p className="truncate font-bold text-white">
                  เลือกอยู่: {title} {artist ? `— ${artist}` : ''}
                </p>
                <p className="truncate font-mono-tech text-[11px] text-cyan-200">
                  {selectedSourceUrl}
                </p>
              </div>
            </div>
          )}

          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-slate-300">
              รายละเอียดเพลง (แยกให้อัตโนมัติจากชื่อคลิป)
            </span>
            <button
              type="button"
              onClick={() => {
                setTitle(artist);
                setArtist(title);
              }}
              className="inline-flex items-center gap-1 rounded-lg bg-white/8 px-2.5 py-1 text-[11px] text-slate-300 hover:bg-white/15"
            >
              <ArrowLeftRight className="h-3 w-3" />
              สลับชื่อเพลง/ศิลปิน
            </button>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label htmlFor="add-song-title" className="mb-1 block text-[11px] text-slate-400">
                ชื่อเพลง (ใช้ค้นหาเนื้อเพลง)
              </label>
              <input
                id="add-song-title"
                type="text"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="เช่น ถ้าเธอรักฉันจริง"
                className="w-full rounded-xl border border-white/15 bg-black/40 px-3 py-2 text-sm text-white focus:border-[#ff5a1f] focus:outline-none"
              />
            </div>
            <div>
              <label htmlFor="add-song-artist" className="mb-1 block text-[11px] text-slate-400">
                ชื่อศิลปิน
              </label>
              <input
                id="add-song-artist"
                type="text"
                value={artist}
                onChange={(e) => setArtist(e.target.value)}
                placeholder="เช่น Three Man Down"
                className="w-full rounded-xl border border-white/15 bg-black/40 px-3 py-2 text-sm text-white focus:border-[#ff5a1f] focus:outline-none"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label htmlFor="add-song-mode" className="mb-1 block text-xs text-slate-400">
                โหมดการเล่น
              </label>
              <select
                id="add-song-mode"
                value={mode}
                onChange={(e) => setMode(e.target.value as QueueMode)}
                className="w-full rounded-xl border border-white/15 bg-[#0f131d] px-3 py-2 text-sm text-white"
              >
                <option value="stem_ai">Stem AI 4 ช่อง + เนื้อเพลงทับ MV</option>
                <option value="karaoke_direct">คาราโอเกะสำเร็จรูป (เล่น YouTube ตรงข้าม AI)</option>
              </select>
            </div>
            <div>
              <label htmlFor="add-song-format" className="mb-1 block text-xs text-slate-400">
                รูปแบบไฟล์เสียง (เก็บในโฟลเดอร์เพลงบน Drive 5TB)
              </label>
              <select
                id="add-song-format"
                value={audioFormat}
                onChange={(e) => setAudioFormat(e.target.value as AudioFormat)}
                className="w-full rounded-xl border border-white/15 bg-[#0f131d] px-3 py-2 text-sm text-white"
              >
                <option value="flac">FLAC (Lossless 100% — ค่าเริ่มต้น)</option>
                <option value="opus">Opus 256k (โหลดเร็วสุด ~25MB)</option>
                <option value="wav">WAV (ไม่บีบอัด 0% ~168MB)</option>
              </select>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-white/5 px-3.5 py-2.5 text-xs">
            <label className="flex cursor-pointer items-center gap-2 text-slate-200">
              <input
                type="checkbox"
                checked={playNext}
                onChange={(e) => setPlayNext(e.target.checked)}
                className="h-4 w-4 accent-[#ff5a1f]"
              />
              ลัดคิว (Play Next — จบเพลงนี้ขึ้นทันที)
            </label>
            <label className="flex cursor-pointer items-center gap-2 text-slate-200">
              <input
                type="checkbox"
                checked={createAdditionalFormat}
                onChange={(e) => setCreateAdditionalFormat(e.target.checked)}
                className="h-4 w-4 accent-[#ff5a1f]"
              />
              สร้างฟอร์แมตใหม่เพิ่ม (เก็บไฟล์ฟอร์แมตเดิมไว้ด้วย)
            </label>
          </div>
        </div>

        {error && <p className="text-xs font-medium text-rose-400">{error}</p>}

        <div className="flex justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={() => dialogRef.current?.close()}
            className="rounded-xl border border-white/10 bg-white/5 px-4 py-2 text-sm text-slate-300 hover:bg-white/10"
          >
            ยกเลิก
          </button>
          <button
            type="submit"
            disabled={submitting}
            className="inline-flex items-center gap-1.5 rounded-xl bg-[#ff5a1f] px-5 py-2 text-sm font-bold text-white shadow hover:bg-[#ff6d38] disabled:opacity-50"
          >
            <Sparkles className="h-4 w-4" />
            {submitting ? 'กำลังเพิ่ม...' : 'เพิ่มเข้าคิว'}
          </button>
        </div>
      </form>
    </dialog>
  );
}
