'use client';

import { memo, useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  Check,
  CheckCircle2,
  ChevronDown,
  CornerDownRight,
  Loader2,
  Music2,
  Plus,
  User,
  Youtube,
} from 'lucide-react';
import type { AudioFormat, SlimQueueSong } from '@/lib/types';
import type { YouTubeSearchItem } from '@/lib/youtube-search';
import {
  invalidateLibraryQuickCache,
  type SongSubmitPayload,
} from './YouTubeMusicSearchBar';

const FULL_LIBRARY_CACHE_TTL_MS = 30_000;
let fullLibraryCache: {
  fetchedAt: number;
  songs: SlimQueueSong[];
  total: number;
  hasMore: boolean;
} | null = null;

interface InlineSearchResultsViewProps {
  query: string;
  defaultAudioFormat: AudioFormat;
  defaultReplaceExisting: boolean;
  requestedBy: string;
  onRequestedByChange: (name: string) => void;
  onClose: () => void;
  onSubmitSong: (payload: SongSubmitPayload) => Promise<void>;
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

export const InlineSearchResultsView = memo(function InlineSearchResultsView({
  query,
  defaultAudioFormat,
  defaultReplaceExisting,
  requestedBy,
  onRequestedByChange,
  onClose,
  onSubmitSong,
}: InlineSearchResultsViewProps) {
  const abortRef = useRef<AbortController | null>(null);

  const [audioFormat, setAudioFormat] = useState<AudioFormat>(defaultAudioFormat);
  const [karaokeDirectOnly, setKaraokeDirectOnly] = useState(false);
  const [createAdditionalFormat, setCreateAdditionalFormat] = useState(defaultReplaceExisting);

  const [searching, setSearching] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [resultLimit, setResultLimit] = useState(8);
  const [hasMore, setHasMore] = useState(false);
  const [cachedResults, setCachedResults] = useState<SlimQueueSong[]>([]);
  const [youtubeResults, setYoutubeResults] = useState<YouTubeSearchItem[]>([]);
  const [youtubeProbe, setYoutubeProbe] = useState<YouTubeSearchItem | null>(null);
  const [probeTitle, setProbeTitle] = useState('');
  const [probeArtist, setProbeArtist] = useState('');
  const [error, setError] = useState<string | null>(null);

  // Ready Library state
  const [readyLibrary, setReadyLibrary] = useState<SlimQueueSong[]>(
    () => fullLibraryCache?.songs ?? []
  );
  const [readyTotal, setReadyTotal] = useState<number>(
    () => fullLibraryCache?.total ?? 0
  );
  const [readyHasMore, setReadyHasMore] = useState<boolean>(
    () => fullLibraryCache?.hasMore ?? false
  );
  const [loadingLibrary, setLoadingLibrary] = useState(false);
  const [loadingMoreLibrary, setLoadingMoreLibrary] = useState(false);

  // Per-card concurrent add feedback (Set allows rapid multi-song tapping!)
  const [addingKeys, setAddingKeys] = useState<Set<string>>(() => new Set());
  const [addedKeys, setAddedKeys] = useState<Record<string, boolean>>({});

  useEffect(() => {
    setAudioFormat(defaultAudioFormat);
    setCreateAdditionalFormat(defaultReplaceExisting);
  }, [defaultAudioFormat, defaultReplaceExisting]);

  const loadReadyLibrary = useCallback(async (offset = 0, append = false) => {
    if (
      !append &&
      offset === 0 &&
      fullLibraryCache &&
      Date.now() - fullLibraryCache.fetchedAt < FULL_LIBRARY_CACHE_TTL_MS
    ) {
      setReadyLibrary(fullLibraryCache.songs);
      setReadyTotal(fullLibraryCache.total);
      setReadyHasMore(fullLibraryCache.hasMore);
      return;
    }

    if (append) setLoadingMoreLibrary(true);
    else setLoadingLibrary(true);
    try {
      const res = await fetch(`/api/songs/library?limit=12&offset=${offset}`);
      if (!res.ok) return;
      const data = (await res.json()) as LibraryApiResponse;
      const songs = data.songs || [];
      if (!append && offset === 0) {
        fullLibraryCache = {
          fetchedAt: Date.now(),
          songs,
          total: data.total || 0,
          hasMore: Boolean(data.hasMore),
        };
      }
      setReadyLibrary((prev) => {
        if (!append) return songs;
        const seen = new Set(prev.map((s) => s.id));
        const merged = [...prev];
        for (const item of songs) {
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

  const runSearch = useCallback(async (q: string, limit = 8, isMore = false) => {
    const trimmed = q.trim();
    if (trimmed.length < 2) {
      setCachedResults([]);
      setYoutubeResults([]);
      setYoutubeProbe(null);
      setHasMore(false);
      return;
    }

    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;

    if (isMore) setLoadingMore(true);
    else setSearching(true);
    setError(null);

    try {
      const res = await fetch(
        `/api/search?q=${encodeURIComponent(trimmed)}&limit=${limit}`,
        { signal: ctrl.signal }
      );
      if (!res.ok) throw new Error('ค้นหาไม่สำเร็จ');
      const data = (await res.json()) as SearchApiResponse;
      setCachedResults(data.cached || []);
      setYoutubeResults(data.youtubeResults || []);
      setYoutubeProbe(data.youtubeProbe || null);
      if (data.youtubeProbe) {
        setProbeTitle(data.youtubeProbe.title);
        setProbeArtist(data.youtubeProbe.artist);
      }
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

  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      void loadReadyLibrary(0, false);
    } else {
      void runSearch(trimmed, 8, false);
    }
  }, [query, loadReadyLibrary, runSearch]);

  const handleQueueSong = useCallback(
    async (key: string, payload: SongSubmitPayload) => {
      let alreadyAdding = false;
      setAddingKeys((prev) => {
        if (prev.has(key)) {
          alreadyAdding = true;
          return prev;
        }
        const next = new Set(prev);
        next.add(key);
        return next;
      });
      if (alreadyAdding) return;

      setError(null);
      try {
        await onSubmitSong(payload);
        fullLibraryCache = null;
        invalidateLibraryQuickCache();
        setAddedKeys((prev) => ({ ...prev, [key]: true }));
        setTimeout(() => {
          setAddedKeys((prev) => {
            const next = { ...prev };
            delete next[key];
            return next;
          });
        }, 3000);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'เพิ่มเพลงไม่สำเร็จ');
      } finally {
        setAddingKeys((prev) => {
          if (!prev.has(key)) return prev;
          const next = new Set(prev);
          next.delete(key);
          return next;
        });
      }
    },
    [onSubmitSong]
  );

  const trimmed = query.trim();

  return (
    <section
      aria-label="ผลการค้นหาและคลังเพลง"
      className="flex flex-col gap-5 pb-40"
    >
      {/* Slim Top Toolbar: Back to Stage + Compact Inline Options */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-white/10 bg-[#12141c] px-4 py-3">
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={onClose}
            className="inline-flex min-h-[44px] items-center gap-1.5 rounded-full bg-white/10 px-4 py-2 text-xs font-bold text-white transition hover:bg-white/20 active:scale-[0.98]"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            กลับหน้าเวที
          </button>
          <div>
            <h2 className="text-sm font-bold text-white sm:text-base">
              {trimmed ? `ผลการค้นหา “${trimmed}”` : `คลังเพลงพร้อมร้องทันที (${readyTotal})`}
            </h2>
            <p className="text-xs text-slate-400">
              กดที่ชื่อเพลงหรือปกเพื่อเพิ่มเข้าคิวทันที • หรือกดปุ่ม &ldquo;ลัดคิว&rdquo; เพื่อแทรกเล่นถัดไป
            </p>
          </div>
        </div>

        {/* Compact Settings Pills */}
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <label className="inline-flex min-h-[40px] items-center gap-1.5 rounded-full border border-white/10 bg-black/30 px-3 py-1 text-slate-300">
            <User className="h-3.5 w-3.5 text-slate-400" />
            <span className="text-slate-400">ผู้ขอ:</span>
            <input
              type="text"
              value={requestedBy}
              onChange={(e) => onRequestedByChange(e.target.value)}
              className="w-24 bg-transparent text-base font-semibold text-white focus:outline-none [@media(pointer:fine)]:w-20 [@media(pointer:fine)]:text-xs"
            />
          </label>

          <div className="inline-flex overflow-hidden rounded-full border border-white/12 bg-black/30 p-0.5">
            {(['flac', 'opus', 'wav'] as AudioFormat[]).map((fmt) => (
              <button
                key={fmt}
                type="button"
                onClick={() => setAudioFormat(fmt)}
                className={`rounded-full px-2.5 py-0.5 font-mono-tech text-[11px] font-bold uppercase transition ${
                  audioFormat === fmt
                    ? 'bg-[#ff5a1f] text-white'
                    : 'text-slate-400 hover:text-white'
                }`}
              >
                {fmt}
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={() => setKaraokeDirectOnly((v) => !v)}
            title="ข้ามการแยกเสียง AI สำหรับคลิปที่เป็นคาราโอเกะอยู่แล้ว"
            className={`rounded-full border px-3 py-1 text-xs font-semibold transition ${
              karaokeDirectOnly
                ? 'border-cyan-400/40 bg-cyan-500/20 text-cyan-200'
                : 'border-white/10 bg-white/5 text-slate-300 hover:bg-white/10'
            }`}
          >
            คาราโอเกะตรง: {karaokeDirectOnly ? 'เปิด' : 'อัตโนมัติ'}
          </button>

          <button
            type="button"
            onClick={() => setCreateAdditionalFormat((v) => !v)}
            title="เก็บฟอร์แมตใหม่เพิ่มโดยไม่ลบฟอร์แมตเดิม"
            className={`hidden rounded-full border px-3 py-1 text-xs font-semibold transition xl:inline-flex ${
              createAdditionalFormat
                ? 'border-emerald-400/40 bg-emerald-500/15 text-emerald-200'
                : 'border-white/10 bg-white/5 text-slate-400 hover:bg-white/10'
            }`}
          >
            เก็บหลายฟอร์แมต: {createAdditionalFormat ? 'เปิด' : 'ปิด'}
          </button>
        </div>
      </div>

      {error && (
        <div className="rounded-xl border border-rose-500/35 bg-rose-500/10 px-4 py-2.5 text-xs text-rose-200">
          {error}
        </div>
      )}

      {/* Direct YouTube Link Probe Card */}
      {trimmed && youtubeProbe && (
        <div className="rounded-2xl border border-[#ff5a1f]/40 bg-[#ff5a1f]/8 p-4">
          <div className="flex flex-col gap-4 sm:flex-row sm:items-center">
            <div className="aspect-video w-full shrink-0 overflow-hidden rounded-xl bg-black sm:w-56">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={youtubeProbe.thumbnailUrl}
                alt={probeTitle}
                className="h-full w-full object-cover"
              />
            </div>
            <div className="flex-1 space-y-2.5">
              <div className="flex items-center gap-2 text-xs font-bold text-[#ff8c52]">
                <Youtube className="h-4 w-4" />
                ตรวจพบลิงก์ YouTube โดยตรง
              </div>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <input
                  type="text"
                  value={probeTitle}
                  onChange={(e) => setProbeTitle(e.target.value)}
                  placeholder="ชื่อเพลง"
                  className="rounded-lg border border-white/15 bg-black/40 px-3 py-2 text-base text-white focus:border-[#ff5a1f] focus:outline-none [@media(pointer:fine)]:text-sm"
                />
                <input
                  type="text"
                  value={probeArtist}
                  onChange={(e) => setProbeArtist(e.target.value)}
                  placeholder="ศิลปิน"
                  className="rounded-lg border border-white/15 bg-black/40 px-3 py-2 text-base text-white focus:border-[#ff5a1f] focus:outline-none [@media(pointer:fine)]:text-sm"
                />
              </div>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={addingKeys.has('probe_full')}
                  onClick={() =>
                    void handleQueueSong('probe_full', {
                      sourceInput: youtubeProbe.sourceUrl,
                      title: probeTitle || youtubeProbe.title,
                      artist: probeArtist || youtubeProbe.artist,
                      durationSec: youtubeProbe.durationSec,
                      requestedBy: requestedBy.trim() || 'Host',
                      modeOverride:
                        karaokeDirectOnly || youtubeProbe.isKaraokeDirect
                          ? 'karaoke_direct'
                          : 'stem_ai',
                      audioFormatOverride: audioFormat,
                      replaceExisting: createAdditionalFormat,
                      playNext: false,
                    })
                  }
                  className="inline-flex min-h-[44px] items-center gap-1.5 rounded-full bg-[#ff5a1f] px-4 py-2 text-xs font-bold text-white transition hover:bg-[#ff6d38] active:scale-[0.98]"
                >
                  {addingKeys.has('probe_full') ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : addedKeys['probe_full'] ? (
                    <Check className="h-3.5 w-3.5" />
                  ) : (
                    <Plus className="h-3.5 w-3.5" />
                  )}
                  {addedKeys['probe_full'] ? 'เพิ่มเข้าคิวแล้ว ✓' : 'เพิ่มเพลงนี้เข้าคิว'}
                </button>
                <button
                  type="button"
                  disabled={addingKeys.has('probe_full_next')}
                  onClick={() =>
                    void handleQueueSong('probe_full_next', {
                      sourceInput: youtubeProbe.sourceUrl,
                      title: probeTitle || youtubeProbe.title,
                      artist: probeArtist || youtubeProbe.artist,
                      durationSec: youtubeProbe.durationSec,
                      requestedBy: requestedBy.trim() || 'Host',
                      modeOverride:
                        karaokeDirectOnly || youtubeProbe.isKaraokeDirect
                          ? 'karaoke_direct'
                          : 'stem_ai',
                      audioFormatOverride: audioFormat,
                      replaceExisting: createAdditionalFormat,
                      playNext: true,
                    })
                  }
                  className="inline-flex min-h-[44px] items-center gap-1.5 rounded-full border border-amber-400/35 bg-amber-500/20 px-4 py-2 text-xs font-bold text-amber-200 transition hover:bg-amber-500 hover:text-slate-950 active:scale-[0.98]"
                >
                  <CornerDownRight className="h-3.5 w-3.5" />
                  {addedKeys['probe_full_next'] ? 'ลัดคิวแล้ว ✓' : 'ลัดคิว'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Mode 1: Empty Query -> Full Ready Songs Library Grid */}
      {!trimmed && (
        <div className="space-y-4">
          {loadingLibrary ? (
            <div className="flex items-center justify-center gap-2 py-16 text-sm text-slate-400">
              <Loader2 className="h-5 w-5 animate-spin text-[#ff5a1f]" />
              กำลังโหลดคลังเพลงพร้อมร้อง...
            </div>
          ) : readyLibrary.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-white/12 bg-[#12141c] py-14 text-center text-sm text-slate-400">
              ยังไม่มีเพลงในคลังพร้อมร้อง — พิมพ์ชื่อเพลงในช่องค้นหาด้านบนเพื่อค้นหาจาก YouTube ได้เลยครับ
            </div>
          ) : (
            <>
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
                {readyLibrary.map((song) => {
                  const key = `full_lib_${song.id}`;
                  const jumpKey = `${key}_next`;
                  const isAdding = addingKeys.has(key);
                  const isJumping = addingKeys.has(jumpKey);
                  const isAdded = Boolean(addedKeys[key]);
                  const isJumped = Boolean(addedKeys[jumpKey]);
                  const sourceUrl = song.youtubeId
                    ? `https://www.youtube.com/watch?v=${song.youtubeId}`
                    : song.canonicalKey;

                  return (
                    <article
                      key={song.id}
                      className="card-deferred group flex flex-col overflow-hidden rounded-2xl border border-white/10 bg-[#12141c] transition hover:border-emerald-400/40"
                    >
                      <button
                        type="button"
                        disabled={isAdding || isJumping}
                        onClick={() =>
                          void handleQueueSong(key, {
                            sourceInput: sourceUrl,
                            title: song.title,
                            artist: song.artist,
                            durationSec: song.durationSec,
                            requestedBy: requestedBy.trim() || 'Host',
                            modeOverride:
                              karaokeDirectOnly || song.isKaraokeDirect
                                ? 'karaoke_direct'
                                : 'stem_ai',
                            audioFormatOverride: song.audioFormat || audioFormat,
                            replaceExisting: false,
                            playNext: false,
                          })
                        }
                        title="กดที่ปกหรือชื่อเพลงเพื่อเพิ่มเข้าคิวทันที"
                        className="flex flex-1 flex-col text-left transition active:scale-[0.98] disabled:opacity-60"
                      >
                        <div className="relative aspect-video w-full overflow-hidden bg-black">
                          {song.thumbnailUrl ? (
                            /* eslint-disable-next-line @next/next/no-img-element */
                            <img
                              src={song.thumbnailUrl}
                              alt={song.title}
                              loading="lazy"
                              decoding="async"
                              className="h-full w-full object-cover transition duration-300 [@media(hover:hover)]:group-hover:scale-105"
                            />
                          ) : (
                            <div className="flex h-full w-full items-center justify-center text-slate-500">
                              <Music2 className="h-8 w-8" />
                            </div>
                          )}
                          <span className="absolute left-2.5 top-2.5 rounded-full bg-emerald-500/90 px-2.5 py-0.5 text-[11px] font-bold text-slate-950">
                            {song.audioFormat.toUpperCase()} พร้อมร้อง
                          </span>
                          {song.durationSec > 0 && (
                            <span className="absolute bottom-2 right-2 rounded bg-black/80 px-1.5 py-0.5 font-mono-tech text-[11px] font-semibold text-white">
                              {formatDurationClock(song.durationSec)}
                            </span>
                          )}
                          {isAdded && (
                            <span className="absolute inset-0 flex items-center justify-center bg-black/65 text-xs font-bold text-emerald-300">
                              <Check className="mr-1 h-4 w-4" />
                              เพิ่มเข้าคิวแล้ว
                            </span>
                          )}
                        </div>

                        <div className="flex-1 p-3.5 pb-2">
                          <div className="flex items-center gap-1.5">
                            <p className="line-clamp-1 text-sm font-bold text-white group-hover:text-emerald-300">
                              {song.title}
                            </p>
                            {isAdding && (
                              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-emerald-300" />
                            )}
                          </div>
                          <p className="mt-0.5 line-clamp-1 text-xs text-slate-400">
                            {song.artist}
                          </p>
                          <div className="mt-2 flex flex-wrap gap-1">
                            {(song.voiceCoverCount ?? 0) > 0 && (
                              <span className="rounded bg-fuchsia-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-fuchsia-200">
                                AI Voice ×{song.voiceCoverCount}
                              </span>
                            )}
                            {song.lyricsMode === 'concert' && (
                              <span className="rounded bg-cyan-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-cyan-200">
                                Concert Sync
                              </span>
                            )}
                          </div>
                        </div>
                      </button>

                      <div className="px-3.5 pb-3.5 pt-1">
                        <button
                          type="button"
                          disabled={isAdding || isJumping}
                          onClick={() =>
                            void handleQueueSong(jumpKey, {
                              sourceInput: sourceUrl,
                              title: song.title,
                              artist: song.artist,
                              durationSec: song.durationSec,
                              requestedBy: requestedBy.trim() || 'Host',
                              modeOverride:
                                karaokeDirectOnly || song.isKaraokeDirect
                                  ? 'karaoke_direct'
                                  : 'stem_ai',
                              audioFormatOverride: song.audioFormat || audioFormat,
                              replaceExisting: false,
                              playNext: true,
                            })
                          }
                          className={`inline-flex min-h-[44px] w-full items-center justify-center gap-1.5 rounded-xl border px-3 py-2 text-xs font-bold transition active:scale-[0.98] ${
                            isJumped
                              ? 'border-emerald-400/40 bg-emerald-500/25 text-emerald-200'
                              : 'border-amber-400/30 bg-amber-500/15 text-amber-200 hover:bg-amber-500 hover:text-slate-950'
                          }`}
                        >
                          {isJumping ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : isJumped ? (
                            <Check className="h-3.5 w-3.5" />
                          ) : (
                            <CornerDownRight className="h-3.5 w-3.5" />
                          )}
                          {isJumped ? 'ลัดคิวแล้ว' : 'ลัดคิว'}
                        </button>
                      </div>
                    </article>
                  );
                })}
              </div>

              {readyHasMore && (
                <div className="flex justify-center pt-2">
                  <button
                    type="button"
                    disabled={loadingMoreLibrary}
                    onClick={() => void loadReadyLibrary(readyLibrary.length, true)}
                    className="inline-flex items-center gap-1.5 rounded-full border border-white/15 bg-white/8 px-5 py-2 text-xs font-semibold text-white transition hover:bg-white/15 disabled:opacity-50"
                  >
                    {loadingMoreLibrary ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <ChevronDown className="h-4 w-4" />
                    )}
                    โหลดเพลงในคลังเพิ่ม
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* Mode 2: Non-Empty Query -> Cached Matches + Big YouTube Results Grid */}
      {trimmed && (
        <div className="space-y-6">
          {searching ? (
            <div className="flex items-center justify-center gap-2 py-16 text-sm text-slate-400">
              <Loader2 className="h-5 w-5 animate-spin text-[#ff5a1f]" />
              กำลังค้นหา “{trimmed}” จากคลังเพลงและ YouTube...
            </div>
          ) : (
            <>
              {/* Cached Ready Matches */}
              {cachedResults.length > 0 && (
                <div className="space-y-3">
                  <div className="flex items-center gap-2 text-xs font-bold text-emerald-300">
                    <CheckCircle2 className="h-4 w-4" />
                    เจอในคลังเพลงที่แยกเสียงไว้แล้ว ({cachedResults.length})
                  </div>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                    {cachedResults.map((song) => {
                      const key = `match_${song.id}`;
                      const jumpKey = `${key}_next`;
                      const isAdding = addingKeys.has(key);
                      const isJumping = addingKeys.has(jumpKey);
                      const isAdded = Boolean(addedKeys[key]);
                      const isJumped = Boolean(addedKeys[jumpKey]);
                      const sourceUrl = song.youtubeId
                        ? `https://www.youtube.com/watch?v=${song.youtubeId}`
                        : song.canonicalKey;

                      return (
                        <div
                          key={song.id}
                          className="card-deferred flex items-center gap-2.5 rounded-xl border border-emerald-400/25 bg-emerald-500/[0.06] p-2.5"
                        >
                          <button
                            type="button"
                            disabled={isAdding || isJumping}
                            onClick={() =>
                              void handleQueueSong(key, {
                                sourceInput: sourceUrl,
                                title: song.title,
                                artist: song.artist,
                                durationSec: song.durationSec,
                                requestedBy: requestedBy.trim() || 'Host',
                                modeOverride:
                                  karaokeDirectOnly || song.isKaraokeDirect
                                    ? 'karaoke_direct'
                                    : 'stem_ai',
                                audioFormatOverride: song.audioFormat || audioFormat,
                                replaceExisting: false,
                                playNext: false,
                              })
                            }
                            className="group flex min-h-[44px] min-w-0 flex-1 items-center gap-3 text-left transition active:scale-[0.98]"
                          >
                            <div className="h-14 w-24 shrink-0 overflow-hidden rounded-lg bg-black">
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
                                  <Music2 className="h-5 w-5" />
                                </div>
                              )}
                            </div>
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5">
                                <p className="truncate text-sm font-bold text-white group-hover:text-emerald-300">
                                  {song.title}
                                </p>
                                {isAdded && (
                                  <span className="shrink-0 rounded bg-emerald-500/25 px-1.5 py-0.5 text-[10px] font-bold text-emerald-200">
                                    เข้าคิวแล้ว ✓
                                  </span>
                                )}
                              </div>
                              <p className="truncate text-xs text-slate-300">{song.artist}</p>
                            </div>
                          </button>
                          <button
                            type="button"
                            disabled={isAdding || isJumping}
                            onClick={() =>
                              void handleQueueSong(jumpKey, {
                                sourceInput: sourceUrl,
                                title: song.title,
                                artist: song.artist,
                                durationSec: song.durationSec,
                                requestedBy: requestedBy.trim() || 'Host',
                                modeOverride:
                                  karaokeDirectOnly || song.isKaraokeDirect
                                    ? 'karaoke_direct'
                                    : 'stem_ai',
                                audioFormatOverride: song.audioFormat || audioFormat,
                                replaceExisting: false,
                                playNext: true,
                              })
                            }
                            className={`inline-flex min-h-[44px] shrink-0 items-center gap-1 rounded-full border px-3 py-1.5 text-xs font-bold transition active:scale-[0.98] ${
                              isJumped
                                ? 'border-emerald-400/40 bg-emerald-500/25 text-emerald-100'
                                : 'border-amber-400/35 bg-amber-500/18 text-amber-200 hover:bg-amber-500 hover:text-slate-950'
                            }`}
                          >
                            {isJumping ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : isJumped ? (
                              <Check className="h-3.5 w-3.5" />
                            ) : (
                              <CornerDownRight className="h-3.5 w-3.5" />
                            )}
                            {isJumped ? 'ลัดคิวแล้ว' : 'ลัดคิว'}
                          </button>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Big 16:9 YouTube Search Results */}
              <div className="space-y-3">
                <div className="flex items-center gap-2 text-xs font-bold text-slate-300">
                  <Youtube className="h-4 w-4 text-rose-400" />
                  ผลลัพธ์จาก YouTube ({youtubeResults.length})
                </div>

                {youtubeResults.length === 0 && !youtubeProbe ? (
                  <div className="rounded-2xl border border-white/10 bg-[#12141c] py-12 text-center text-sm text-slate-400">
                    ไม่พบคลิป YouTube ที่ตรงกับ &ldquo;{trimmed}&rdquo; ลองเปลี่ยนคำค้นหาหรือวางลิงก์โดยตรงได้เลยครับ
                  </div>
                ) : (
                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
                    {youtubeResults.map((yt) => {
                      const key = `yt_full_${yt.youtubeId}`;
                      const jumpKey = `${key}_next`;
                      const isAdding = addingKeys.has(key);
                      const isJumping = addingKeys.has(jumpKey);
                      const isAdded = Boolean(addedKeys[key]);
                      const isJumped = Boolean(addedKeys[jumpKey]);
                      const isReadyCached = yt.cachedSong?.status === 'ready';

                      return (
                        <article
                          key={yt.youtubeId}
                          className="card-deferred group flex flex-col overflow-hidden rounded-2xl border border-white/10 bg-[#12141c] transition hover:border-white/25"
                        >
                          <button
                            type="button"
                            disabled={isAdding || isJumping}
                            onClick={() =>
                              void handleQueueSong(key, {
                                sourceInput: yt.sourceUrl,
                                title: yt.title,
                                artist: yt.artist,
                                durationSec: yt.durationSec,
                                requestedBy: requestedBy.trim() || 'Host',
                                modeOverride:
                                  karaokeDirectOnly || yt.isKaraokeDirect
                                    ? 'karaoke_direct'
                                    : 'stem_ai',
                                audioFormatOverride: audioFormat,
                                replaceExisting: createAdditionalFormat,
                                playNext: false,
                              })
                            }
                            title="กดที่ปกหรือชื่อเพลงเพื่อเพิ่มเข้าคิวทันที"
                            className="flex flex-1 flex-col text-left transition active:scale-[0.98] disabled:opacity-60"
                          >
                            <div className="relative aspect-video w-full overflow-hidden bg-black">
                              {/* eslint-disable-next-line @next/next/no-img-element */}
                              <img
                                src={yt.thumbnailUrl}
                                alt={yt.title}
                                loading="lazy"
                                decoding="async"
                                className="h-full w-full object-cover transition duration-300 [@media(hover:hover)]:group-hover:scale-105"
                              />
                              {isReadyCached && (
                                <span className="absolute left-2 top-2 rounded-full bg-emerald-500/90 px-2 py-0.5 text-[10px] font-bold text-slate-950">
                                  พร้อมร้องทันที
                                </span>
                              )}
                              {!isReadyCached && yt.isKaraokeDirect && (
                                <span className="absolute left-2 top-2 rounded-full bg-cyan-500/90 px-2 py-0.5 text-[10px] font-bold text-slate-950">
                                  คาราโอเกะตรง
                                </span>
                              )}
                              {yt.durationText && (
                                <span className="absolute bottom-2 right-2 rounded bg-black/80 px-1.5 py-0.5 font-mono-tech text-[11px] font-semibold text-white">
                                  {yt.durationText}
                                </span>
                              )}
                              {isAdded && (
                                <span className="absolute inset-0 flex items-center justify-center bg-black/65 text-xs font-bold text-emerald-300">
                                  <Check className="mr-1 h-4 w-4" />
                                  เพิ่มเข้าคิวแล้ว
                                </span>
                              )}
                            </div>

                            <div className="flex-1 p-3.5 pb-2">
                              <div className="flex items-start gap-1.5">
                                <p className="line-clamp-2 flex-1 text-sm font-bold leading-snug text-white group-hover:text-[#ff8c52]">
                                  {yt.title}
                                </p>
                                {isAdding && (
                                  <Loader2 className="mt-0.5 h-3.5 w-3.5 shrink-0 animate-spin text-[#ff7a2f]" />
                                )}
                              </div>
                              <p className="mt-1 truncate text-xs text-slate-400">
                                {yt.artist || yt.channel}
                                {yt.viewsText ? ` • ${yt.viewsText}` : ''}
                              </p>
                            </div>
                          </button>

                          <div className="px-3.5 pb-3.5 pt-1">
                            <button
                              type="button"
                              disabled={isAdding || isJumping}
                              onClick={() =>
                                void handleQueueSong(jumpKey, {
                                  sourceInput: yt.sourceUrl,
                                  title: yt.title,
                                  artist: yt.artist,
                                  durationSec: yt.durationSec,
                                  requestedBy: requestedBy.trim() || 'Host',
                                  modeOverride:
                                    karaokeDirectOnly || yt.isKaraokeDirect
                                      ? 'karaoke_direct'
                                      : 'stem_ai',
                                  audioFormatOverride: audioFormat,
                                  replaceExisting: createAdditionalFormat,
                                  playNext: true,
                                })
                              }
                              className={`inline-flex min-h-[44px] w-full items-center justify-center gap-1.5 rounded-xl border px-3 py-2 text-xs font-bold transition active:scale-[0.98] ${
                                isJumped
                                  ? 'border-emerald-400/40 bg-emerald-500/25 text-emerald-200'
                                  : 'border-amber-400/30 bg-amber-500/15 text-amber-200 hover:bg-amber-500 hover:text-slate-950'
                              }`}
                            >
                              {isJumping ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              ) : isJumped ? (
                                <Check className="h-3.5 w-3.5" />
                              ) : (
                                <CornerDownRight className="h-3.5 w-3.5" />
                              )}
                              {isJumped ? 'ลัดคิวแล้ว' : 'ลัดคิว'}
                            </button>
                          </div>
                        </article>
                      );
                    })}
                  </div>
                )}

                {hasMore && (
                  <div className="flex justify-center pt-2">
                    <button
                      type="button"
                      disabled={loadingMore}
                      onClick={() => void runSearch(trimmed, Math.min(24, resultLimit + 8), true)}
                      className="inline-flex min-h-[44px] items-center gap-1.5 rounded-full border border-white/15 bg-white/8 px-5 py-2 text-xs font-semibold text-white transition hover:bg-white/15 active:scale-[0.98] disabled:opacity-50"
                    >
                      {loadingMore ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <ChevronDown className="h-4 w-4" />
                      )}
                      โหลดคลิป YouTube เพิ่ม (More)
                    </button>
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      )}
    </section>
  );
});
