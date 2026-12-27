'use client';

import { memo, useCallback, useEffect, useRef, useState } from 'react';
import {
  Check,
  Clock,
  CornerDownRight,
  Library,
  Loader2,
  Music2,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import type { AudioFormat, QueueMode, SlimQueueSong } from '@/lib/types';
import type { YouTubeSearchItem } from '@/lib/youtube-search';

const HISTORY_STORAGE_KEY = 'bandbox_search_history_v1';
const MAX_HISTORY = 6;

export interface SongSubmitPayload {
  sourceInput: string;
  title?: string;
  artist?: string;
  durationSec?: number;
  requestedBy?: string;
  modeOverride: QueueMode;
  audioFormatOverride: AudioFormat;
  replaceExisting: boolean;
  playNext: boolean;
}

interface YouTubeMusicSearchBarProps {
  query?: string;
  onQueryChange?: (q: string) => void;
  onOpenFullSearch: (q: string) => void;
  onQuickAddSong: (payload: SongSubmitPayload) => Promise<{ startedPlaying?: boolean } | void>;
  defaultAudioFormat: AudioFormat;
  defaultReplaceExisting: boolean;
  requestedBy: string;
  focusSignal?: number;
}

const LIBRARY_CACHE_TTL_MS = 30_000;
let libraryQuickCache: {
  fetchedAt: number;
  songs: SlimQueueSong[];
  total: number;
} | null = null;

export function invalidateLibraryQuickCache(): void {
  libraryQuickCache = null;
}

interface SuggestApiResponse {
  query: string;
  suggestions: string[];
}

interface QuickSearchApiResponse {
  query: string;
  youtubeProbe: YouTubeSearchItem | null;
  cached: SlimQueueSong[];
  youtubeResults: YouTubeSearchItem[];
}

interface LibraryQuickResponse {
  songs: SlimQueueSong[];
  total: number;
}

function formatClock(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return '';
  const total = Math.floor(sec);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function readHistory(): string[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(HISTORY_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).slice(0, MAX_HISTORY)
      : [];
  } catch {
    return [];
  }
}

function writeHistory(items: string[]): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(items.slice(0, MAX_HISTORY)));
  } catch {
    // ignore storage quota errors
  }
}

export const YouTubeMusicSearchBar = memo(function YouTubeMusicSearchBar({
  query = '',
  onQueryChange,
  onOpenFullSearch,
  onQuickAddSong,
  defaultAudioFormat,
  defaultReplaceExisting,
  requestedBy,
  focusSignal = 0,
}: YouTubeMusicSearchBarProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const suggestAbortRef = useRef<AbortController | null>(null);
  const searchAbortRef = useRef<AbortController | null>(null);

  // Isolated live typing state — NEVER re-renders HostStagePage on every keystroke!
  const [localQuery, setLocalQuery] = useState(query);
  const [open, setOpen] = useState(false);
  const [history, setHistory] = useState<string[]>([]);
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const [quickCached, setQuickCached] = useState<SlimQueueSong[]>([]);
  const [quickYoutube, setQuickYoutube] = useState<YouTubeSearchItem[]>([]);
  const [youtubeProbe, setYoutubeProbe] = useState<YouTubeSearchItem | null>(null);
  const [librarySongs, setLibrarySongs] = useState<SlimQueueSong[]>(
    () => libraryQuickCache?.songs ?? []
  );
  const [libraryTotal, setLibraryTotal] = useState<number>(
    () => libraryQuickCache?.total ?? 0
  );
  const [loadingQuick, setLoadingQuick] = useState(false);
  const [highlightIdx, setHighlightIdx] = useState(-1);
  const [addingKeys, setAddingKeys] = useState<Set<string>>(() => new Set());
  const [addedKeys, setAddedKeys] = useState<Record<string, boolean>>({});

  useEffect(() => {
    setLocalQuery(query);
  }, [query]);

  useEffect(() => {
    setHistory(readHistory());
  }, []);

  useEffect(() => {
    if (focusSignal > 0) {
      inputRef.current?.focus();
      setOpen(true);
    }
  }, [focusSignal]);

  // Close dropdown on click outside (never interrupts playback!)
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [open]);

  // Load top Ready Library songs when dropdown opens (with 30s client-side cache!)
  useEffect(() => {
    if (!open) return;
    if (libraryQuickCache && Date.now() - libraryQuickCache.fetchedAt < LIBRARY_CACHE_TTL_MS) {
      setLibrarySongs(libraryQuickCache.songs);
      setLibraryTotal(libraryQuickCache.total);
      return;
    }
    let cancelled = false;
    void fetch('/api/songs/library?limit=6&offset=0')
      .then((r) => (r.ok ? r.json() : null))
      .then((data: LibraryQuickResponse | null) => {
        if (!cancelled && data) {
          const songs = data.songs || [];
          const total = data.total || 0;
          libraryQuickCache = { fetchedAt: Date.now(), songs, total };
          setLibrarySongs(songs);
          setLibraryTotal(total);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [open]);

  // Fast YouTube Autocomplete suggestions (~160ms debounce)
  useEffect(() => {
    if (!open) return;
    const trimmed = localQuery.trim();
    if (!trimmed) {
      setSuggestions([]);
      setHighlightIdx(-1);
      return;
    }

    const timer = setTimeout(() => {
      suggestAbortRef.current?.abort();
      const ctrl = new AbortController();
      suggestAbortRef.current = ctrl;

      void fetch(`/api/search/suggest?q=${encodeURIComponent(trimmed)}`, {
        signal: ctrl.signal,
      })
        .then((r) => (r.ok ? r.json() : null))
        .then((data: SuggestApiResponse | null) => {
          if (!ctrl.signal.aborted && data) {
            setSuggestions((data.suggestions || []).slice(0, 5));
            setHighlightIdx(-1);
          }
        })
        .catch(() => {});
    }, 160);

    return () => clearTimeout(timer);
  }, [localQuery, open]);

  // Instant matching songs (cached + top 4 YouTube) (~320ms debounce, no sync spinner flicker!)
  useEffect(() => {
    if (!open) return;
    const trimmed = localQuery.trim();
    if (trimmed.length < 2) {
      setQuickCached([]);
      setQuickYoutube([]);
      setYoutubeProbe(null);
      setLoadingQuick(false);
      return;
    }

    const timer = setTimeout(() => {
      searchAbortRef.current?.abort();
      const ctrl = new AbortController();
      searchAbortRef.current = ctrl;
      setLoadingQuick(true);

      void fetch(`/api/search?q=${encodeURIComponent(trimmed)}&limit=4`, {
        signal: ctrl.signal,
      })
        .then((r) => (r.ok ? r.json() : null))
        .then((data: QuickSearchApiResponse | null) => {
          if (!ctrl.signal.aborted && data) {
            setQuickCached((data.cached || []).slice(0, 3));
            setQuickYoutube((data.youtubeResults || []).slice(0, 4));
            setYoutubeProbe(data.youtubeProbe || null);
          }
        })
        .catch(() => {})
        .finally(() => {
          if (!ctrl.signal.aborted) setLoadingQuick(false);
        });
    }, 320);

    return () => clearTimeout(timer);
  }, [localQuery, open]);

  const saveToHistory = useCallback((term: string) => {
    const clean = term.trim();
    if (!clean || /^https?:\/\//i.test(clean)) return;
    setHistory((prev) => {
      const next = [clean, ...prev.filter((h) => h.toLowerCase() !== clean.toLowerCase())].slice(
        0,
        MAX_HISTORY
      );
      writeHistory(next);
      return next;
    });
  }, []);

  const removeHistoryItem = useCallback((term: string) => {
    setHistory((prev) => {
      const next = prev.filter((h) => h !== term);
      writeHistory(next);
      return next;
    });
  }, []);

  const triggerFullSearch = useCallback(
    (term: string) => {
      const clean = term.trim();
      if (clean) saveToHistory(clean);
      setLocalQuery(clean);
      onQueryChange?.(clean);
      setOpen(false);
      inputRef.current?.blur();
      onOpenFullSearch(clean);
    },
    [onOpenFullSearch, onQueryChange, saveToHistory]
  );

  const handleInstantAdd = useCallback(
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

      try {
        const res = await onQuickAddSong(payload);
        invalidateLibraryQuickCache();
        setAddedKeys((prev) => ({ ...prev, [key]: true }));
        if (res?.startedPlaying) {
          setOpen(false);
          inputRef.current?.blur();
        }
        setTimeout(() => {
          setAddedKeys((prev) => {
            const next = { ...prev };
            delete next[key];
            return next;
          });
        }, 2500);
      } finally {
        setAddingKeys((prev) => {
          if (!prev.has(key)) return prev;
          const next = new Set(prev);
          next.delete(key);
          return next;
        });
      }
    },
    [onQuickAddSong]
  );

  const trimmed = localQuery.trim();
  const navRows = trimmed ? suggestions : history;

  // Deduplicate YouTube rows against cached matches
  const cachedKeysSet = new Set(quickCached.map((c) => c.canonicalKey));
  const filteredYoutube = quickYoutube.filter((yt) => !cachedKeysSet.has(yt.canonicalKey));

  return (
    <div
      ref={containerRef}
      className="relative order-3 w-full md:order-2 md:max-w-xl md:flex-1"
    >
      {/* YouTube Music–Style Real Editable Top Search Input */}
      <div
        className={`flex min-h-[44px] items-center gap-2.5 border transition ${
          open
            ? 'rounded-t-2xl border-white/25 bg-[#0c0e15] shadow-2xl'
            : 'rounded-full border-white/12 bg-[#141720] hover:border-white/25 hover:bg-[#1a1d27]'
        } px-3.5 py-2`}
      >
        <Search className="h-4 w-4 shrink-0 text-slate-400" />
        <input
          ref={inputRef}
          type="text"
          value={localQuery}
          onFocus={() => setOpen(true)}
          onChange={(e) => {
            setLocalQuery(e.target.value);
            if (!open) setOpen(true);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              setOpen(false);
              inputRef.current?.blur();
            } else if (e.key === 'ArrowDown' && navRows.length > 0) {
              e.preventDefault();
              setHighlightIdx((prev) => (prev + 1) % navRows.length);
            } else if (e.key === 'ArrowUp' && navRows.length > 0) {
              e.preventDefault();
              setHighlightIdx((prev) => (prev <= 0 ? navRows.length - 1 : prev - 1));
            } else if (e.key === 'Enter') {
              e.preventDefault();
              if (highlightIdx >= 0 && highlightIdx < navRows.length) {
                triggerFullSearch(navRows[highlightIdx]);
              } else {
                triggerFullSearch(localQuery);
              }
            }
          }}
          placeholder="ค้นหาเพลง ศิลปิน หรือวางลิงก์ YouTube..."
          aria-label="ค้นหาเพลง YouTube หรือคลังเพลงพร้อมร้อง"
          aria-expanded={open}
          role="combobox"
          aria-autocomplete="list"
          className="w-full bg-transparent text-base text-white placeholder:text-slate-400 focus:outline-none [@media(pointer:fine)]:text-sm"
        />
        {loadingQuick && <Loader2 className="h-4 w-4 shrink-0 animate-spin text-slate-400" />}
        {localQuery && (
          <button
            type="button"
            onClick={() => {
              setLocalQuery('');
              onQueryChange?.('');
              setHighlightIdx(-1);
              inputRef.current?.focus();
            }}
            aria-label="ล้างคำค้นหา"
            className="flex h-8 w-8 items-center justify-center rounded-full text-slate-400 transition hover:bg-white/10 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        )}
      </div>

      {/* Seamless YouTube Music Live Dropdown (Never interrupts active playback!) */}
      {open && (
        <div className="absolute inset-x-0 top-full z-50 max-h-[75vh] overflow-y-auto rounded-b-2xl border border-t-0 border-white/25 bg-[#0c0e15] shadow-[0_24px_60px_rgba(0,0,0,0.85)]">
          {/* Empty Query: History + Ready Library Quick Picks */}
          {!trimmed && (
            <div>
              {history.length > 0 && (
                <div className="border-b border-white/8 py-1.5">
                  {history.map((item, idx) => (
                    <div
                      key={item}
                      className={`flex items-center justify-between gap-2 px-3.5 py-2 text-sm transition ${
                        highlightIdx === idx
                          ? 'bg-white/10 text-white'
                          : 'text-slate-200 hover:bg-white/6'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => triggerFullSearch(item)}
                        className="flex min-w-0 flex-1 items-center gap-3 text-left"
                      >
                        <Clock className="h-4 w-4 shrink-0 text-slate-500" />
                        <span className="truncate">{item}</span>
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          removeHistoryItem(item);
                        }}
                        aria-label={`ลบประวัติ ${item}`}
                        className="rounded p-1 text-slate-500 transition hover:bg-white/10 hover:text-rose-300"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              )}

              {/* Instant Ready Library Songs */}
              {librarySongs.length > 0 && (
                <div className="py-2">
                  <div className="flex items-center justify-between px-3.5 pb-1.5">
                    <span className="inline-flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-emerald-300">
                      <Library className="h-3.5 w-3.5" />
                      คลังพร้อมร้องทันที ({libraryTotal}) • กดชื่อเพลงเพื่อเพิ่มคิว
                    </span>
                    <button
                      type="button"
                      onClick={() => triggerFullSearch('')}
                      className="text-xs font-semibold text-slate-300 transition hover:text-white"
                    >
                      ดูทั้งหมด →
                    </button>
                  </div>

                  {librarySongs.slice(0, 5).map((song) => {
                    const key = `lib_${song.id}`;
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
                        className="card-deferred flex items-center gap-2.5 px-3.5 py-2 transition hover:bg-white/[0.06]"
                      >
                        <button
                          type="button"
                          disabled={isAdding || isJumping}
                          onClick={() =>
                            void handleInstantAdd(key, {
                              sourceInput: sourceUrl,
                              title: song.title,
                              artist: song.artist,
                              durationSec: song.durationSec,
                              requestedBy,
                              modeOverride: song.isKaraokeDirect ? 'karaoke_direct' : 'stem_ai',
                              audioFormatOverride: song.audioFormat || defaultAudioFormat,
                              replaceExisting: false,
                              playNext: false,
                            })
                          }
                          title="กดเพื่อเพิ่มเข้าคิวทันที"
                          className="group flex min-h-[44px] min-w-0 flex-1 items-center gap-3 text-left transition active:scale-[0.98] disabled:opacity-60"
                        >
                          <div className="relative h-9 w-14 shrink-0 overflow-hidden rounded bg-white/8">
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
                                <Music2 className="h-4 w-4" />
                              </div>
                            )}
                          </div>

                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5">
                              <p className="truncate text-sm font-medium text-white group-hover:text-[#ff8c52]">
                                {song.title}
                              </p>
                              {isAdding && (
                                <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[#ff7a2f]" />
                              )}
                              {isAdded && (
                                <span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-emerald-500/20 px-1.5 py-0.5 text-[10px] font-bold text-emerald-200">
                                  <Check className="h-3 w-3" />
                                  เข้าคิวแล้ว
                                </span>
                              )}
                            </div>
                            <div className="flex items-center gap-1.5 text-xs text-slate-400">
                              <span className="shrink-0 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-bold text-emerald-300">
                                {song.audioFormat.toUpperCase()} พร้อมร้อง
                              </span>
                              <span className="truncate">{song.artist}</span>
                              {song.durationSec > 0 && (
                                <span className="shrink-0 font-mono-tech text-[11px] text-slate-500">
                                  • {formatClock(song.durationSec)}
                                </span>
                              )}
                            </div>
                          </div>
                        </button>

                        <button
                          type="button"
                          disabled={isAdding || isJumping}
                          onClick={() =>
                            void handleInstantAdd(jumpKey, {
                              sourceInput: sourceUrl,
                              title: song.title,
                              artist: song.artist,
                              durationSec: song.durationSec,
                              requestedBy,
                              modeOverride: song.isKaraokeDirect ? 'karaoke_direct' : 'stem_ai',
                              audioFormatOverride: song.audioFormat || defaultAudioFormat,
                              replaceExisting: false,
                              playNext: true,
                            })
                          }
                          className={`inline-flex min-h-[44px] shrink-0 items-center gap-1 rounded-full border px-3 text-xs font-bold transition active:scale-[0.98] ${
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
                    );
                  })}
                </div>
              )}

              {history.length === 0 && librarySongs.length === 0 && (
                <div className="px-4 py-5 text-center text-xs text-slate-400">
                  พิมพ์ชื่อเพลง ศิลปิน หรือวางลิงก์ YouTube เพื่อค้นหาทันที
                </div>
              )}
            </div>
          )}

          {/* Active Query: Fixed-Height Autocomplete Strip (Zero Layout Shift!) + Instant Song Matches */}
          {trimmed && (
            <div>
              {/* 1. Reserved Fixed-Height Autocomplete Chip Strip (prevents results below jumping mid-tap!) */}
              <div className="flex h-12 items-center gap-1.5 overflow-x-auto border-b border-white/8 bg-white/[0.02] px-3.5">
                {suggestions.length > 0 ? (
                  suggestions.map((sug, idx) => (
                    <button
                      key={sug}
                      type="button"
                      onClick={() => triggerFullSearch(sug)}
                      className={`inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border px-3 text-xs transition active:scale-[0.98] ${
                        highlightIdx === idx
                          ? 'border-[#ff5a1f]/60 bg-white/15 text-white'
                          : 'border-white/12 bg-white/6 text-slate-200 hover:bg-white/12 hover:text-white'
                      }`}
                    >
                      <Search className="h-3 w-3 shrink-0 text-slate-400" />
                      <span className="max-w-[200px] truncate">{sug}</span>
                    </button>
                  ))
                ) : (
                  <span className="text-xs text-slate-500">
                    กด Enter เพื่อค้นหา &ldquo;{trimmed}&rdquo; ทั้งหมด
                  </span>
                )}
              </div>

              {/* Direct YouTube URL Probe */}
              {youtubeProbe && (
                <div className="border-b border-white/8 bg-[#ff5a1f]/8 px-3.5 py-2.5">
                  <div className="flex items-center gap-2.5">
                    <button
                      type="button"
                      disabled={addingKeys.has('probe') || addingKeys.has('probe_next')}
                      onClick={() =>
                        void handleInstantAdd('probe', {
                          sourceInput: youtubeProbe.sourceUrl,
                          title: youtubeProbe.title,
                          artist: youtubeProbe.artist,
                          durationSec: youtubeProbe.durationSec,
                          requestedBy,
                          modeOverride: youtubeProbe.isKaraokeDirect ? 'karaoke_direct' : 'stem_ai',
                          audioFormatOverride: defaultAudioFormat,
                          replaceExisting: defaultReplaceExisting,
                          playNext: false,
                        })
                      }
                      className="group flex min-h-[44px] min-w-0 flex-1 items-center gap-3 text-left transition active:scale-[0.98]"
                    >
                      <div className="h-10 w-16 shrink-0 overflow-hidden rounded bg-black/50">
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img
                          src={youtubeProbe.thumbnailUrl}
                          alt={youtubeProbe.title}
                          loading="lazy"
                          decoding="async"
                          className="h-full w-full object-cover"
                        />
                      </div>
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-sm font-semibold text-white group-hover:text-[#ff8c52]">
                          {youtubeProbe.title}
                        </p>
                        <p className="truncate text-xs text-slate-300">
                          {youtubeProbe.artist || youtubeProbe.channel} • กดเพื่อเพิ่มคิว
                        </p>
                      </div>
                    </button>
                    <button
                      type="button"
                      disabled={addingKeys.has('probe') || addingKeys.has('probe_next')}
                      onClick={() =>
                        void handleInstantAdd('probe_next', {
                          sourceInput: youtubeProbe.sourceUrl,
                          title: youtubeProbe.title,
                          artist: youtubeProbe.artist,
                          durationSec: youtubeProbe.durationSec,
                          requestedBy,
                          modeOverride: youtubeProbe.isKaraokeDirect ? 'karaoke_direct' : 'stem_ai',
                          audioFormatOverride: defaultAudioFormat,
                          replaceExisting: defaultReplaceExisting,
                          playNext: true,
                        })
                      }
                      className="inline-flex min-h-[44px] shrink-0 items-center gap-1 rounded-full border border-amber-400/35 bg-amber-500/20 px-3 text-xs font-bold text-amber-200 transition hover:bg-amber-500 hover:text-slate-950 active:scale-[0.98]"
                    >
                      <CornerDownRight className="h-3.5 w-3.5" />
                      ลัดคิว
                    </button>
                  </div>
                </div>
              )}

              {/* 2. Instant Song Matches (Ready Cache + Top YouTube Videos) */}
              {(quickCached.length > 0 || filteredYoutube.length > 0) && (
                <div className="py-1.5">
                  {quickCached.map((song) => {
                    const key = `qc_${song.id}`;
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
                        className="card-deferred flex items-center gap-2.5 px-3.5 py-2 transition hover:bg-white/[0.06]"
                      >
                        <button
                          type="button"
                          disabled={isAdding || isJumping}
                          onClick={() =>
                            void handleInstantAdd(key, {
                              sourceInput: sourceUrl,
                              title: song.title,
                              artist: song.artist,
                              durationSec: song.durationSec,
                              requestedBy,
                              modeOverride: song.isKaraokeDirect ? 'karaoke_direct' : 'stem_ai',
                              audioFormatOverride: song.audioFormat || defaultAudioFormat,
                              replaceExisting: false,
                              playNext: false,
                            })
                          }
                          title="กดเพื่อเพิ่มเข้าคิวทันที"
                          className="group flex min-h-[44px] min-w-0 flex-1 items-center gap-3 text-left transition active:scale-[0.98] disabled:opacity-60"
                        >
                          <div className="h-10 w-14 shrink-0 overflow-hidden rounded bg-white/8">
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
                                <Music2 className="h-4 w-4" />
                              </div>
                            )}
                          </div>
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5">
                              <p className="truncate text-sm font-medium text-white group-hover:text-[#ff8c52]">
                                {song.title}
                              </p>
                              {isAdding && (
                                <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[#ff7a2f]" />
                              )}
                              {isAdded && (
                                <span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-emerald-500/20 px-1.5 py-0.5 text-[10px] font-bold text-emerald-200">
                                  <Check className="h-3 w-3" />
                                  เข้าคิวแล้ว
                                </span>
                              )}
                            </div>
                            <div className="flex items-center gap-1.5 text-xs text-slate-400">
                              <span className="shrink-0 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-bold text-emerald-300">
                                พร้อมร้อง
                              </span>
                              <span className="truncate">{song.artist}</span>
                            </div>
                          </div>
                        </button>
                        <button
                          type="button"
                          disabled={isAdding || isJumping}
                          onClick={() =>
                            void handleInstantAdd(jumpKey, {
                              sourceInput: sourceUrl,
                              title: song.title,
                              artist: song.artist,
                              durationSec: song.durationSec,
                              requestedBy,
                              modeOverride: song.isKaraokeDirect ? 'karaoke_direct' : 'stem_ai',
                              audioFormatOverride: song.audioFormat || defaultAudioFormat,
                              replaceExisting: false,
                              playNext: true,
                            })
                          }
                          className={`inline-flex min-h-[44px] shrink-0 items-center gap-1 rounded-full border px-3 text-xs font-bold transition active:scale-[0.98] ${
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
                    );
                  })}

                  {filteredYoutube.map((yt) => {
                    const key = `yt_${yt.youtubeId}`;
                    const jumpKey = `${key}_next`;
                    const isAdding = addingKeys.has(key);
                    const isJumping = addingKeys.has(jumpKey);
                    const isAdded = Boolean(addedKeys[key]);
                    const isJumped = Boolean(addedKeys[jumpKey]);

                    return (
                      <div
                        key={yt.youtubeId}
                        className="card-deferred flex items-center gap-2.5 px-3.5 py-2 transition hover:bg-white/[0.06]"
                      >
                        <button
                          type="button"
                          disabled={isAdding || isJumping}
                          onClick={() =>
                            void handleInstantAdd(key, {
                              sourceInput: yt.sourceUrl,
                              title: yt.title,
                              artist: yt.artist,
                              durationSec: yt.durationSec,
                              requestedBy,
                              modeOverride: yt.isKaraokeDirect ? 'karaoke_direct' : 'stem_ai',
                              audioFormatOverride: defaultAudioFormat,
                              replaceExisting: defaultReplaceExisting,
                              playNext: false,
                            })
                          }
                          title="กดเพื่อเพิ่มเข้าคิวทันที"
                          className="group flex min-h-[44px] min-w-0 flex-1 items-center gap-3 text-left transition active:scale-[0.98] disabled:opacity-60"
                        >
                          <div className="relative h-10 w-14 shrink-0 overflow-hidden rounded bg-white/8">
                            {/* eslint-disable-next-line @next/next/no-img-element */}
                            <img
                              src={yt.thumbnailUrl}
                              alt={yt.title}
                              loading="lazy"
                              decoding="async"
                              className="h-full w-full object-cover"
                            />
                          </div>
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5">
                              <p className="truncate text-sm font-medium text-white group-hover:text-[#ff8c52]">
                                {yt.title}
                              </p>
                              {isAdding && (
                                <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[#ff7a2f]" />
                              )}
                              {isAdded && (
                                <span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-emerald-500/20 px-1.5 py-0.5 text-[10px] font-bold text-emerald-200">
                                  <Check className="h-3 w-3" />
                                  เข้าคิวแล้ว
                                </span>
                              )}
                            </div>
                            <p className="truncate text-xs text-slate-400">
                              {yt.artist || yt.channel}
                              {yt.durationText ? ` • ${yt.durationText}` : ''}
                              {yt.viewsText ? ` • ${yt.viewsText}` : ''}
                            </p>
                          </div>
                        </button>
                        <button
                          type="button"
                          disabled={isAdding || isJumping}
                          onClick={() =>
                            void handleInstantAdd(jumpKey, {
                              sourceInput: yt.sourceUrl,
                              title: yt.title,
                              artist: yt.artist,
                              durationSec: yt.durationSec,
                              requestedBy,
                              modeOverride: yt.isKaraokeDirect ? 'karaoke_direct' : 'stem_ai',
                              audioFormatOverride: defaultAudioFormat,
                              replaceExisting: defaultReplaceExisting,
                              playNext: true,
                            })
                          }
                          className={`inline-flex min-h-[44px] shrink-0 items-center gap-1 rounded-full border px-3 text-xs font-bold transition active:scale-[0.98] ${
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
                    );
                  })}
                </div>
              )}

              {/* Footer: View all big-card results */}
              <button
                type="button"
                onClick={() => triggerFullSearch(trimmed)}
                className="flex min-h-[44px] w-full items-center justify-between border-t border-white/10 bg-white/[0.03] px-4 py-2.5 text-xs font-semibold text-slate-200 transition hover:bg-white/[0.08] hover:text-white"
              >
                <span className="truncate">
                  ดูผลค้นหาทั้งหมดสำหรับ &ldquo;{trimmed}&rdquo;
                </span>
                <span className="shrink-0 rounded bg-white/10 px-1.5 py-0.5 font-mono-tech text-[10px] text-slate-300">
                  Enter ↵
                </span>
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
});
