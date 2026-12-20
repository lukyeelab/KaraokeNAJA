'use client';

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  ArrowLeftRight,
  CheckCircle2,
  Loader2,
  Plus,
  Search,
  Sparkles,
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
  youtubeProbe: YouTubeSearchItem | null;
  cached: SlimQueueSong[];
  youtubeResults: YouTubeSearchItem[];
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
  const [selectedSourceUrl, setSelectedSourceUrl] = useState('');
  const [selectedThumb, setSelectedThumb] = useState<string | null>(null);
  const [selectedDurationSec, setSelectedDurationSec] = useState<number>(0);
  const [title, setTitle] = useState('');
  const [artist, setArtist] = useState('');
  const [requestedBy, setRequestedBy] = useState('Host');
  const [mode, setMode] = useState<QueueMode>('stem_ai');
  const [audioFormat, setAudioFormat] = useState<AudioFormat>(defaultAudioFormat);
  const [replaceExisting, setReplaceExisting] = useState(defaultReplaceExisting);
  const [playNext, setPlayNext] = useState(false);

  const [searching, setSearching] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [quickAddingId, setQuickAddingId] = useState<string | null>(null);
  const [cachedResults, setCachedResults] = useState<SlimQueueSong[]>([]);
  const [youtubeResults, setYoutubeResults] = useState<YouTubeSearchItem[]>([]);
  const [selectedInfo, setSelectedInfo] = useState<YouTubeSearchItem | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setAudioFormat(defaultAudioFormat);
    setReplaceExisting(defaultReplaceExisting);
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
    async (rawQuery: string) => {
      const q = rawQuery.trim();
      if (q.length < 2) {
        setYoutubeResults([]);
        setCachedResults([]);
        return;
      }

      searchAbortRef.current?.abort();
      const ctrl = new AbortController();
      searchAbortRef.current = ctrl;

      setSearching(true);
      setError(null);
      try {
        const res = await fetch(`/api/search?q=${encodeURIComponent(q)}`, {
          signal: ctrl.signal,
        });
        if (!res.ok) throw new Error('ค้นหาไม่สำเร็จ');
        const data = (await res.json()) as SearchApiResponse;
        setCachedResults(data.cached || []);
        setYoutubeResults(data.youtubeResults || []);
        if (data.youtubeProbe) {
          applySelectedYouTube(data.youtubeProbe);
        }
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        setError('ค้นหา YouTube ไม่สำเร็จ กรุณาลองอีกครั้ง');
      } finally {
        if (!ctrl.signal.aborted) setSearching(false);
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
      return;
    }
    const timer = setTimeout(() => {
      void runSearch(trimmed);
    }, 450);
    return () => clearTimeout(timer);
  }, [query, open, runSearch]);

  const resetForm = () => {
    setQuery('');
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
        replaceExisting,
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
        replaceExisting,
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
        replaceExisting,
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
      className="studio-dialog !max-w-[min(95vw,48rem)]"
    >
      <div className="flex items-center justify-between border-b border-white/10 px-5 py-4">
        <h1 id={titleId} className="inline-flex items-center gap-2 font-display text-lg font-bold text-white">
          <Youtube className="h-5 w-5 text-[#ff5a1f]" />
          ค้นหาเพลงจาก YouTube &amp; คลังเพลง
        </h1>
        <button
          type="button"
          onClick={() => dialogRef.current?.close()}
          className="rounded-lg p-1.5 text-slate-400 hover:bg-white/10 hover:text-white"
          aria-label="ปิดหน้าต่าง"
        >
          <X className="h-5 w-5" />
        </button>
      </div>

      <form onSubmit={handleSubmit} className="studio-scroll max-h-[84vh] space-y-4 overflow-y-auto p-5">
        {/* Search Input */}
        <div>
          <label htmlFor="add-song-source" className="mb-1.5 block text-xs font-semibold text-slate-300">
            พิมพ์ชื่อเพลง / ศิลปิน (ค้นหาเหมือน YouTube อัตโนมัติ) หรือวางลิงก์ YouTube
          </label>
          <div className="flex gap-2">
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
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
                    void runSearch(query);
                  }
                }}
                placeholder="เช่น ถ้าเธอรักฉันจริง, ทรงอย่างแบด, หรือวางลิงก์ https://youtu.be/..."
                className="w-full rounded-xl border border-white/15 bg-black/40 py-2.5 pl-9 pr-3 text-sm text-white placeholder:text-slate-500 focus:border-[#ff5a1f] focus:outline-none"
              />
            </div>
            <button
              type="button"
              onClick={() => void runSearch(query)}
              disabled={searching}
              className="inline-flex items-center gap-1.5 rounded-xl bg-[#ff5a1f]/20 px-4 py-2 text-xs font-bold text-[#ff8c3a] ring-1 ring-[#ff5a1f]/40 hover:bg-[#ff5a1f]/30 disabled:opacity-50"
            >
              {searching ? <Loader2 className="h-4 w-4 animate-spin" /> : <Search className="h-4 w-4" />}
              ค้นหา
            </button>
          </div>
        </div>

        {/* Section 1: Cached Library Matches FIRST (zero AI wait, keeps YouTube MV link!) */}
        {cachedResults.length > 0 && (
          <div className="space-y-2 rounded-2xl border border-emerald-400/25 bg-emerald-500/8 p-3">
            <p className="inline-flex items-center gap-1.5 text-xs font-bold text-emerald-300">
              <CheckCircle2 className="h-4 w-4" />
              มีในฐานข้อมูลแล้ว ({cachedResults.length} เพลง — ใช้ไฟล์แคชทันที ไม่ต้องแยกใหม่!)
            </p>
            <div className="max-h-36 space-y-1.5 overflow-y-auto pr-1">
              {cachedResults.map((s) => (
                <div
                  key={s.id}
                  className="flex items-center justify-between gap-2 rounded-xl border border-white/10 bg-[#131722] p-2"
                >
                  <button
                    type="button"
                    onClick={() => {
                      const ytUrl = s.youtubeId
                        ? `https://www.youtube.com/watch?v=${s.youtubeId}`
                        : s.title;
                      setSelectedSourceUrl(ytUrl);
                      setSelectedThumb(s.thumbnailUrl);
                      setSelectedDurationSec(s.durationSec);
                      setTitle(s.title);
                      setArtist(s.artist);
                      setMode(s.isKaraokeDirect ? 'karaoke_direct' : 'stem_ai');
                    }}
                    className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
                  >
                    {s.thumbnailUrl && (
                      /* eslint-disable-next-line @next/next/no-img-element */
                      <img
                        src={s.thumbnailUrl}
                        alt={s.title}
                        className="h-10 w-16 shrink-0 rounded-md object-cover"
                      />
                    )}
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-xs font-bold text-white">{s.title}</p>
                      <p className="truncate text-[11px] text-slate-400">
                        {s.artist || 'ไม่ระบุศิลปิน'} •{' '}
                        <span className="font-mono-tech text-emerald-300">
                          {s.audioFormat.toUpperCase()} ({s.status})
                        </span>
                      </p>
                    </div>
                  </button>
                  <button
                    type="button"
                    disabled={quickAddingId === s.id}
                    onClick={() => void handleQuickAddCached(s)}
                    className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-emerald-500 px-3 py-1.5 text-xs font-bold text-slate-950 hover:bg-emerald-400 disabled:opacity-50"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    เพิ่มเลย
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Section 2: Live YouTube Search Results (with Thumbnails, Duration, Views & Auto-Split) */}
        {(searching || youtubeResults.length > 0) && (
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <p className="text-xs font-bold text-slate-300">
                ผลลัพธ์จาก YouTube (คลิกเลือกเพื่อดึงชื่อเพลง/ศิลปิน หรือกด &quot;+ เพิ่มเลย&quot;)
              </p>
              {searching && (
                <span className="inline-flex items-center gap-1 text-[11px] text-cyan-300">
                  <Loader2 className="h-3 w-3 animate-spin" /> กำลังค้นหาบน YouTube...
                </span>
              )}
            </div>

            <div className="studio-scroll max-h-64 space-y-2 overflow-y-auto pr-1">
              {youtubeResults.map((item) => {
                const isSelected = selectedInfo?.youtubeId === item.youtubeId;
                const inCache = Boolean(item.cachedSong && item.cachedSong.status === 'ready');

                return (
                  <div
                    key={item.youtubeId}
                    className={`flex items-center gap-3 rounded-xl border p-2 transition ${
                      isSelected
                        ? 'border-[#ff5a1f] bg-[#ff5a1f]/15'
                        : 'border-white/10 bg-black/35 hover:border-white/25 hover:bg-white/5'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => applySelectedYouTube(item)}
                      className="flex min-w-0 flex-1 items-center gap-3 text-left"
                    >
                      <div className="relative h-16 w-28 shrink-0 overflow-hidden rounded-lg bg-black">
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img
                          src={item.thumbnailUrl}
                          alt={item.rawTitle}
                          className="h-full w-full object-cover"
                        />
                        {item.durationText && (
                          <span className="absolute bottom-1 right-1 rounded bg-black/85 px-1.5 py-0.5 font-mono-tech text-[10px] font-semibold text-white">
                            {item.durationText}
                          </span>
                        )}
                      </div>

                      <div className="min-w-0 flex-1">
                        <p className="line-clamp-2 text-xs font-bold leading-snug text-white">
                          {item.rawTitle}
                        </p>
                        <p className="mt-0.5 truncate text-[11px] text-slate-400">
                          {item.channel}
                          {item.viewsText ? ` • ${item.viewsText}` : ''}
                        </p>
                        <div className="mt-1 flex flex-wrap items-center gap-1.5">
                          <span className="rounded bg-white/10 px-1.5 py-0.5 text-[10px] text-slate-200">
                            เพลง: {item.title}
                          </span>
                          {item.artist && (
                            <span className="rounded bg-white/10 px-1.5 py-0.5 text-[10px] text-amber-200">
                              ศิลปิน: {item.artist}
                            </span>
                          )}
                          {inCache ? (
                            <span className="rounded bg-emerald-500/25 px-1.5 py-0.5 font-mono-tech text-[10px] font-bold text-emerald-300">
                              มีในคลังแล้ว! ({item.cachedSong!.audioFormat.toUpperCase()})
                            </span>
                          ) : item.isKaraokeDirect ? (
                            <span className="rounded bg-cyan-500/20 px-1.5 py-0.5 text-[10px] text-cyan-200">
                              คาราโอเกะ (Direct)
                            </span>
                          ) : null}
                        </div>
                      </div>
                    </button>

                    <button
                      type="button"
                      disabled={quickAddingId === item.youtubeId}
                      onClick={() => void handleQuickAddYouTube(item)}
                      className="inline-flex shrink-0 items-center gap-1 rounded-xl bg-[#ff5a1f] px-3 py-2 text-xs font-bold text-white shadow hover:bg-[#ff6d38] disabled:opacity-50"
                    >
                      {quickAddingId === item.youtubeId ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Plus className="h-3.5 w-3.5" />
                      )}
                      เพิ่มเลย
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Selected Video Preview Banner */}
        {selectedThumb && selectedSourceUrl && (
          <div className="flex items-center gap-3 rounded-xl border border-cyan-400/35 bg-cyan-500/10 p-2.5 text-xs">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={selectedThumb} alt={title} className="h-12 w-20 rounded-lg object-cover" />
            <div className="min-w-0 flex-1">
              <p className="truncate font-bold text-white">
                เลือกแล้ว: {title} {artist ? `— ${artist}` : ''}
              </p>
              <p className="truncate font-mono-tech text-[11px] text-cyan-200">
                {selectedSourceUrl}
              </p>
            </div>
          </div>
        )}

        {/* Auto-filled & Editable Title / Artist + Quick Swap Button */}
        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-slate-300">
              รายละเอียดเพลง (ระบบแยกให้อัตโนมัติจากชื่อคลิป)
            </span>
            <button
              type="button"
              onClick={() => {
                setTitle(artist);
                setArtist(title);
              }}
              className="inline-flex items-center gap-1 rounded-lg bg-white/8 px-2 py-1 text-[11px] text-slate-300 hover:bg-white/15"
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
        </div>

        {/* Mode & Audio Format */}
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
              รูปแบบไฟล์เสียง (Drive 5TB)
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
              checked={replaceExisting}
              onChange={(e) => setReplaceExisting(e.target.checked)}
              className="h-4 w-4 accent-[#ff5a1f]"
            />
            แทนที่ไฟล์เดิมหากคนละฟอร์แมต
          </label>
        </div>

        <div>
          <label htmlFor="add-song-by" className="mb-1 block text-xs text-slate-400">
            ชื่อผู้ขอเพลง
          </label>
          <input
            id="add-song-by"
            type="text"
            value={requestedBy}
            onChange={(e) => setRequestedBy(e.target.value)}
            className="w-full rounded-xl border border-white/15 bg-black/40 px-3 py-2 text-sm text-white"
          />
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
