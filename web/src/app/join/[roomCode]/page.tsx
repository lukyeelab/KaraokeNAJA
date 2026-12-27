'use client';

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useParams } from 'next/navigation';
import {
  ArrowRight,
  Check,
  ChevronDown,
  Disc3,
  Link2,
  ListMusic,
  Loader2,
  Mic2,
  Music2,
  Plus,
  Search,
  Sparkles,
  Trash2,
  X,
  Zap,
} from 'lucide-react';
import {
  getGuestProfile,
  getGuestProfileSync,
  saveGuestProfile,
  type GuestProfile,
} from '@/lib/cache/guest-profile-idb';
import type { QueueItem, QueueMode, RoomRecord, SlimQueueSong } from '@/lib/types';
import type { YouTubeSearchItem } from '@/lib/youtube-search';
import { canonicalizeSource } from '@/lib/karaoke-detect';

const useIsomorphicLayoutEffect =
  typeof window !== 'undefined' ? useLayoutEffect : useEffect;

const NICKNAME_PRESETS = ['นักร้องนำ', 'โต๊ะ 1', 'โต๊ะ 2', 'สายร็อค', 'สายเศร้า', 'ตัวตึง'];

interface GuestQueuePayload {
  room: RoomRecord;
  playing: QueueItem | null;
  queued: QueueItem[];
  wishlistCount: number;
}

interface AddSongPayload {
  songKey: string;
  sourceUrl: string;
  songTitle?: string;
  songArtist?: string;
  durationSec?: number;
  songMode: QueueMode;
  jumpQueue?: boolean;
  clearInputAfter?: boolean;
}

type PendingGuestAction =
  | { type: 'add'; payload: AddSongPayload }
  | { type: 'jump'; queueItemId: string }
  | null;

interface ToastState {
  id: number;
  message: string;
  tone: 'success' | 'error' | 'info';
  showViewQueue?: boolean;
}

interface UnifiedSearchSong {
  key: string;
  canonicalKey: string;
  sourceUrl: string;
  title: string;
  displayTitle: string;
  artist: string;
  subtitle: string;
  durationSec: number;
  durationText: string;
  thumbnailUrl: string | null;
  isKaraokeDirect: boolean;
  isReadyCached: boolean;
}

function isValidDirectMediaUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!/^https?:\/\/\S+$/i.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

function formatDuration(sec?: number): string {
  if (!sec || !Number.isFinite(sec) || sec <= 0) return '';
  const total = Math.floor(sec);
  const mins = Math.floor(total / 60);
  const rem = total % 60;
  return `${mins}:${rem.toString().padStart(2, '0')}`;
}

function getFriendlySongStatus(item: QueueItem): {
  label: string;
  className: string;
} {
  if (item.id.startsWith('opt_')) {
    return {
      label: 'กำลังเพิ่มเข้าคิว...',
      className: 'border-orange-500/35 bg-orange-500/15 text-orange-300',
    };
  }
  const rawStatus = String(item.song.status || '').toLowerCase();
  if (
    item.mode === 'karaoke_direct' ||
    rawStatus === 'ready' ||
    rawStatus === 'ready_lane1' ||
    rawStatus === 'ready_lane2' ||
    rawStatus === 'done'
  ) {
    return {
      label: 'พร้อมร้อง',
      className: 'border-emerald-500/30 bg-emerald-500/12 text-emerald-300',
    };
  }
  if (rawStatus === 'failed' || rawStatus === 'error') {
    return {
      label: 'เล่นแบบ YouTube',
      className: 'border-zinc-500/30 bg-zinc-500/15 text-zinc-300',
    };
  }
  return {
    label: 'กำลังเตรียมดนตรี...',
    className: 'border-amber-500/30 bg-amber-500/12 text-amber-300',
  };
}

function computeQueueFingerprint(data: GuestQueuePayload): string {
  const roomKey = `${data.room.id}:${data.room.name}:${data.room.updatedAt}:${data.room.settings.allowGuestReorder ? 1 : 0}`;
  const playingKey = data.playing
    ? `${data.playing.id}:${data.playing.song.status}:${data.playing.isPriorityJump ? 1 : 0}`
    : 'none';
  const queuedKey = data.queued
    .map(
      (q) =>
        `${q.id}:${q.position}:${q.song.status}:${q.isPriorityJump ? 1 : 0}:${q.requestedBy}`
    )
    .join('|');
  return `${roomKey}##${playingKey}##${queuedKey}`;
}

export default function GuestJoinPage() {
  const params = useParams<{ roomCode: string }>();
  const roomCode = (params.roomCode || '').toUpperCase();

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const nameDialogRef = useRef<HTMLDialogElement | null>(null);
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const searchAbortRef = useRef<AbortController | null>(null);
  const suggestAbortRef = useRef<AbortController | null>(null);
  const lastMutationAtRef = useRef<number>(0);
  const queueFingerprintRef = useRef<string>('');
  const pendingActionRef = useRef<PendingGuestAction>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const confirmDeleteTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const optimisticSeqRef = useRef<number>(0);

  // Live room & queue state
  const [room, setRoom] = useState<RoomRecord | null>(null);
  const [playing, setPlaying] = useState<QueueItem | null>(null);
  const [queued, setQueued] = useState<QueueItem[]>([]);
  const [initialLoading, setInitialLoading] = useState(true);
  const [roomNotFound, setRoomNotFound] = useState(false);

  // Guest profile (synchronous localStorage mirror + IndexedDB backfill, zero blocking gate)
  const [nickname, setNickname] = useState('');
  const [deviceId, setDeviceId] = useState('');
  const [draftNickname, setDraftNickname] = useState('');
  const [nameModalOpen, setNameModalOpen] = useState(false);
  const [hasPendingAction, setHasPendingAction] = useState(false);

  // Mobile 2-tab view ('queue' default so live queue is immediately visible above the fold)
  const [mobileTab, setMobileTab] = useState<'queue' | 'search'>('queue');

  // Search, suggestions, direct URL & Ready Library
  const [sourceInput, setSourceInput] = useState('');
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const [searching, setSearching] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [resultLimit, setResultLimit] = useState(8);
  const [hasMore, setHasMore] = useState(false);
  const [hasSearched, setHasSearched] = useState(false);
  const [youtubeProbe, setYoutubeProbe] = useState<YouTubeSearchItem | null>(null);
  const [cachedMatches, setCachedMatches] = useState<SlimQueueSong[]>([]);
  const [youtubeResults, setYoutubeResults] = useState<YouTubeSearchItem[]>([]);

  const [readyLibrary, setReadyLibrary] = useState<SlimQueueSong[]>([]);
  const [readyTotal, setReadyTotal] = useState(0);
  const [readyHasMore, setReadyHasMore] = useState(false);
  const [loadingMoreLibrary, setLoadingMoreLibrary] = useState(false);
  const [libraryFilter, setLibraryFilter] = useState('');

  // Per-song submitting / added states & 2-tap safe delete
  const [addingKeys, setAddingKeys] = useState<Record<string, boolean>>({});
  const [addedKeys, setAddedKeys] = useState<Record<string, boolean>>({});
  const [mutatingItemId, setMutatingItemId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [toast, setToast] = useState<ToastState | null>(null);

  const showToast = useCallback(
    (message: string, tone: 'success' | 'error' | 'info' = 'success', showViewQueue = false) => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
      setToast({ id: Date.now(), message, tone, showViewQueue });
      toastTimerRef.current = setTimeout(() => {
        setToast(null);
      }, 4500);
    },
    []
  );

  // Cleanup timers on unmount
  useEffect(() => {
    return () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
      if (confirmDeleteTimerRef.current) clearTimeout(confirmDeleteTimerRef.current);
      searchAbortRef.current?.abort();
      suggestAbortRef.current?.abort();
    };
  }, []);

  // Zero-flash synchronous guest profile init (runs before browser paint, SSR-hydration safe)
  useIsomorphicLayoutEffect(() => {
    const syncProfile = getGuestProfileSync();
    if (syncProfile?.name) {
      setNickname(syncProfile.name);
      setDeviceId(syncProfile.deviceId);
      setDraftNickname(syncProfile.name);
    }
  }, []);

  // Async IndexedDB backfill (in case localStorage was cleared while IndexedDB still has profile)
  useEffect(() => {
    let active = true;
    void getGuestProfile().then((profile) => {
      if (!active || !profile?.name) return;
      setNickname((prev) => prev || profile.name);
      setDeviceId((prev) => prev || profile.deviceId);
      setDraftNickname((prev) => prev || profile.name);
    });
    return () => {
      active = false;
    };
  }, []);

  // Control native <dialog> showModal / close cleanly
  useEffect(() => {
    const dialog = nameDialogRef.current;
    if (!dialog) return;
    if (nameModalOpen) {
      if (!dialog.open) {
        dialog.showModal();
      }
      requestAnimationFrame(() => {
        nameInputRef.current?.focus();
      });
    } else if (dialog.open) {
      dialog.close();
    }
  }, [nameModalOpen]);

  const openNicknameModal = useCallback(
    (pending: PendingGuestAction = null) => {
      pendingActionRef.current = pending;
      setHasPendingAction(Boolean(pending));
      setDraftNickname(nickname);
      setNameModalOpen(true);
    },
    [nickname]
  );

  const closeNicknameModal = useCallback(() => {
    pendingActionRef.current = null;
    setHasPendingAction(false);
    setNameModalOpen(false);
  }, []);

  // Load Ready Library
  const loadReadyLibrary = useCallback(async (offset = 0, append = false) => {
    if (append) setLoadingMoreLibrary(true);
    try {
      const res = await fetch(`/api/songs/library?limit=12&offset=${offset}`);
      if (!res.ok) return;
      const data = (await res.json()) as {
        songs?: SlimQueueSong[];
        total?: number;
        hasMore?: boolean;
      };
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
      setLoadingMoreLibrary(false);
    }
  }, []);

  useEffect(() => {
    void loadReadyLibrary(0, false);
  }, [loadReadyLibrary]);

  // Lightweight background queue sync with fingerprint check + post-mutation cooldown
  const loadQueue = useCallback(
    async (force = false) => {
      if (!roomCode) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      if (!force && Date.now() - lastMutationAtRef.current < 2800) return;

      try {
        const res = await fetch(`/api/rooms/${encodeURIComponent(roomCode)}/queue`);
        if (res.status === 404) {
          setRoomNotFound(true);
          setInitialLoading(false);
          return;
        }
        if (!res.ok) return;
        const data = (await res.json()) as GuestQueuePayload;
        if (!force && Date.now() - lastMutationAtRef.current < 2800) return;

        setRoomNotFound(false);
        setInitialLoading(false);

        const fp = computeQueueFingerprint(data);
        if (fp !== queueFingerprintRef.current) {
          queueFingerprintRef.current = fp;
          setRoom(data.room);
          setPlaying(data.playing);
          setQueued(data.queued);
        }
      } catch {
        // ignore transient offline jitter
      }
    },
    [roomCode]
  );

  useEffect(() => {
    void loadQueue(true);
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') {
        void loadQueue(false);
      }
    }, 3500);

    const onVisChange = () => {
      if (document.visibilityState === 'visible') {
        void loadQueue(false);
      }
    };
    document.addEventListener('visibilitychange', onVisChange);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisChange);
    };
  }, [loadQueue]);

  // Own song & fairness quota detection
  const normalizedName = nickname.trim().toLowerCase();

  const isOwnItem = useCallback(
    (item: QueueItem | null | undefined): boolean => {
      if (!item) return false;
      if (deviceId && item.requestedDeviceId && item.requestedDeviceId === deviceId) {
        return true;
      }
      if (normalizedName && item.requestedBy.trim().toLowerCase() === normalizedName) {
        return true;
      }
      return false;
    },
    [deviceId, normalizedName]
  );

  const activeMyJumpSong = useMemo(() => {
    return (
      [playing, ...queued].find((item): item is QueueItem => {
        if (!item || !item.isPriorityJump) return false;
        return isOwnItem(item);
      }) ?? null
    );
  }, [playing, queued, isOwnItem]);

  const allowGuestReorder = Boolean(room?.settings.allowGuestReorder);
  const canPriorityJumpNow = allowGuestReorder && queued.length > 0 && !activeMyJumpSong;

  // Guest's own queue summary for compact "คิวของคุณ" strip
  const myQueueSummary = useMemo(() => {
    const playingMine = isOwnItem(playing);
    const myQueuedIndices: number[] = [];
    queued.forEach((item, idx) => {
      if (isOwnItem(item)) myQueuedIndices.push(idx);
    });
    if (!playingMine && myQueuedIndices.length === 0) return null;
    return {
      playingMine,
      firstIndex: myQueuedIndices.length > 0 ? myQueuedIndices[0] : -1,
      count: myQueuedIndices.length,
    };
  }, [playing, queued, isOwnItem]);

  // Set of canonical keys / songIds currently in queue for subtle visual confirmation
  const queuedSongKeys = useMemo(() => {
    const set = new Set<string>();
    for (const item of queued) {
      if (item.song.canonicalKey) set.add(item.song.canonicalKey);
      if (item.song.id) set.add(item.song.id);
    }
    return set;
  }, [queued]);

  // Direct URL check
  const directUrl = useMemo(() => {
    const trimmed = sourceInput.trim();
    return isValidDirectMediaUrl(trimmed) ? trimmed : null;
  }, [sourceInput]);

  // Search YouTube + Room Library
  const runSearch = useCallback(async (q: string, limit = 8, isMore = false) => {
    const trimmed = q.trim();
    if (trimmed.length < 2) {
      setCachedMatches([]);
      setYoutubeResults([]);
      setYoutubeProbe(null);
      setHasMore(false);
      setHasSearched(false);
      return;
    }

    searchAbortRef.current?.abort();
    const ctrl = new AbortController();
    searchAbortRef.current = ctrl;

    if (isMore) setLoadingMore(true);
    else setSearching(true);

    try {
      const res = await fetch(
        `/api/search?q=${encodeURIComponent(trimmed)}&limit=${limit}`,
        { signal: ctrl.signal }
      );
      if (!res.ok) return;
      const data = (await res.json()) as {
        hasMore: boolean;
        youtubeProbe: YouTubeSearchItem | null;
        cached: SlimQueueSong[];
        youtubeResults: YouTubeSearchItem[];
      };
      setCachedMatches(data.cached || []);
      setYoutubeResults(data.youtubeResults || []);
      setYoutubeProbe(data.youtubeProbe || null);
      setHasMore(Boolean(data.hasMore));
      setResultLimit(limit);
      setHasSearched(true);
    } catch {
      // ignore aborted or transient error
    } finally {
      if (!ctrl.signal.aborted) {
        setSearching(false);
        setLoadingMore(false);
      }
    }
  }, []);

  // Debounced search when typing (420ms) or immediately for pasted URLs (150ms)
  useEffect(() => {
    const trimmed = sourceInput.trim();
    if (trimmed.length < 2) {
      searchAbortRef.current?.abort();
      setCachedMatches([]);
      setYoutubeResults([]);
      setYoutubeProbe(null);
      setHasMore(false);
      setHasSearched(false);
      setSearching(false);
      return;
    }
    const delay = isValidDirectMediaUrl(trimmed) ? 150 : 420;
    const t = setTimeout(() => {
      void runSearch(trimmed, 8, false);
    }, delay);
    return () => clearTimeout(t);
  }, [sourceInput, runSearch]);

  // Debounced Thai/English autocomplete suggestions (~220ms)
  useEffect(() => {
    const trimmed = sourceInput.trim();
    if (trimmed.length < 1 || isValidDirectMediaUrl(trimmed)) {
      suggestAbortRef.current?.abort();
      setSuggestions([]);
      return;
    }

    const t = setTimeout(() => {
      suggestAbortRef.current?.abort();
      const ctrl = new AbortController();
      suggestAbortRef.current = ctrl;
      void fetch(`/api/search/suggest?q=${encodeURIComponent(trimmed)}`, {
        signal: ctrl.signal,
      })
        .then((res) => (res.ok ? res.json() : null))
        .then((data: { suggestions?: string[] } | null) => {
          if (ctrl.signal.aborted) return;
          setSuggestions(Array.isArray(data?.suggestions) ? data.suggestions : []);
        })
        .catch(() => {
          // ignore
        });
    }, 220);

    return () => clearTimeout(t);
  }, [sourceInput]);

  // Deduplicated unified search results (cached ready hits marked cleanly, never duplicated)
  const unifiedSearchResults = useMemo<UnifiedSearchSong[]>(() => {
    if (directUrl) return [];
    const seen = new Set<string>();
    const out: UnifiedSearchSong[] = [];

    for (const s of cachedMatches) {
      if (s.status !== 'ready') continue;
      const canon = s.canonicalKey || s.id;
      if (seen.has(canon)) continue;
      seen.add(canon);
      out.push({
        key: canon,
        canonicalKey: canon,
        sourceUrl: s.youtubeId ? `https://www.youtube.com/watch?v=${s.youtubeId}` : s.title,
        title: s.title,
        displayTitle: s.title,
        artist: s.artist || '',
        subtitle: s.artist || 'เพลงในคลังพร้อมร้อง',
        durationSec: s.durationSec,
        durationText: formatDuration(s.durationSec),
        thumbnailUrl: s.thumbnailUrl,
        isKaraokeDirect: s.isKaraokeDirect,
        isReadyCached: true,
      });
    }

    for (const item of youtubeResults) {
      const canon = item.canonicalKey || `yt_${item.youtubeId}`;
      if (seen.has(canon)) continue;
      seen.add(canon);
      const isReadyCached = item.cachedSong?.status === 'ready';
      out.push({
        key: canon,
        canonicalKey: canon,
        sourceUrl: item.sourceUrl,
        title: item.title,
        displayTitle: item.rawTitle || item.title,
        artist: item.artist || item.channel,
        subtitle: item.channel || item.artist || 'YouTube',
        durationSec: item.durationSec,
        durationText: item.durationText || formatDuration(item.durationSec),
        thumbnailUrl: item.thumbnailUrl,
        isKaraokeDirect: item.isKaraokeDirect,
        isReadyCached,
      });
    }

    return out;
  }, [cachedMatches, youtubeResults, directUrl]);

  // Filtered Ready Library when search bar is empty
  const filteredReadyLibrary = useMemo(() => {
    const q = libraryFilter.trim().toLowerCase();
    if (!q) return readyLibrary;
    return readyLibrary.filter(
      (s) =>
        s.title.toLowerCase().includes(q) ||
        (s.artist || '').toLowerCase().includes(q)
    );
  }, [readyLibrary, libraryFilter]);

  // Execute Add Song with Optimistic Instant Queue Merge
  const executeAddSong = useCallback(
    async (payload: AddSongPayload, profileOverride?: GuestProfile) => {
      const activeName = (profileOverride?.name ?? nickname).trim();
      const activeDeviceId = (profileOverride?.deviceId ?? deviceId).trim();

      if (!activeName) {
        openNicknameModal({ type: 'add', payload });
        return;
      }

      if (addingKeys[payload.songKey]) return;
      setAddingKeys((prev) => ({ ...prev, [payload.songKey]: true }));

      // 0ms Optimistic Insert: song immediately appears in queue without waiting for round-trip!
      const canonical = canonicalizeSource(payload.sourceUrl);
      const tempId = `opt_${++optimisticSeqRef.current}_${Date.now()}`;
      const nowIso = new Date().toISOString();
      const wasIdle = !playing && queued.length === 0;
      const optimisticSong: SlimQueueSong = {
        id: tempId,
        canonicalKey: canonical.canonicalKey,
        youtubeId: canonical.youtubeId,
        title: payload.songTitle?.trim() || payload.sourceUrl.trim(),
        artist: payload.songArtist?.trim() || '',
        durationSec: payload.durationSec ?? 0,
        thumbnailUrl: canonical.thumbnailUrl,
        isKaraokeDirect: payload.songMode === 'karaoke_direct',
        audioFormat: room?.settings.audioFormat || 'flac',
        status: payload.songMode === 'karaoke_direct' ? 'ready' : 'pending',
        processingTier: payload.songMode === 'karaoke_direct' ? 'direct' : null,
      };
      const optimisticItem: QueueItem = {
        id: tempId,
        roomId: room?.id || roomCode,
        songId: tempId,
        position:
          payload.jumpQueue && queued.length > 0
            ? queued[0].position - 10
            : queued.reduce((m, item) => Math.max(m, item.position), 0) + 100,
        requestedBy: activeName.slice(0, 40),
        requestedDeviceId: activeDeviceId || null,
        isPriorityJump: Boolean(payload.jumpQueue && queued.length > 0),
        mode: payload.songMode,
        status: wasIdle ? 'playing' : 'queued',
        createdAt: nowIso,
        song: optimisticSong,
      };

      lastMutationAtRef.current = Date.now();
      setAddedKeys((prev) => ({ ...prev, [payload.songKey]: true }));
      if (wasIdle) {
        setPlaying(optimisticItem);
      } else {
        setQueued((prev) => [...prev, optimisticItem].sort((a, b) => a.position - b.position));
      }
      if (payload.clearInputAfter) {
        setSourceInput('');
        setYoutubeProbe(null);
      }

      try {
        const res = await fetch(`/api/rooms/${encodeURIComponent(roomCode)}/queue`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sourceInput: payload.sourceUrl,
            title: payload.songTitle || undefined,
            artist: payload.songArtist || undefined,
            durationSec: payload.durationSec || undefined,
            requestedBy: activeName,
            requestedDeviceId: activeDeviceId || undefined,
            modeOverride: payload.songMode,
            playNext: Boolean(payload.jumpQueue),
          }),
        });

        const data = (await res.json().catch(() => ({}))) as {
          queueItem?: QueueItem;
          deduplicatedCacheHit?: boolean;
          error?: string;
        };

        if (!res.ok) {
          throw new Error(data.error || 'เพิ่มเพลงไม่สำเร็จ');
        }

        // Replace temporary optimistic row with confirmed server queueItem
        let rankNumber = queued.length + 1;
        let startedImmediately = wasIdle;
        if (data.queueItem) {
          const created = data.queueItem;
          lastMutationAtRef.current = Date.now();
          if (created.status === 'playing') {
            startedImmediately = true;
            setQueued((prev) => prev.filter((item) => item.id !== tempId && item.id !== created.id));
            setPlaying(created);
          } else {
            startedImmediately = false;
            setPlaying((prev) => (prev?.id === tempId ? null : prev));
            setQueued((prev) => {
              const withoutTemp = prev.filter((item) => item.id !== tempId && item.id !== created.id);
              const merged = [...withoutTemp, created].sort((a, b) => a.position - b.position);
              const idx = merged.findIndex((item) => item.id === created.id);
              if (idx >= 0) rankNumber = idx + 1;
              return merged;
            });
            const optimisticNext = [
              ...queued.filter((i) => i.id !== tempId && i.id !== created.id),
              created,
            ].sort((a, b) => a.position - b.position);
            const foundIdx = optimisticNext.findIndex((i) => i.id === created.id);
            if (foundIdx >= 0) rankNumber = foundIdx + 1;
          }
        }

        const displayTitle =
          data.queueItem?.song?.title || payload.songTitle || 'เพลงใหม่';
        showToast(
          startedImmediately
            ? `กำลังเริ่มเล่น "${displayTitle}" บนเวทีเลย!`
            : payload.jumpQueue
              ? `ลัดคิว "${displayTitle}" ขึ้นคิว #${rankNumber} แล้ว`
              : `เพิ่ม "${displayTitle}" เข้าคิว #${rankNumber} แล้ว`,
          'success',
          true
        );
      } catch (err) {
        // Roll back optimistic row on error (e.g. 409 priority jump limit)
        setPlaying((prev) => (prev?.id === tempId ? null : prev));
        setQueued((prev) => prev.filter((item) => item.id !== tempId));
        setAddedKeys((prev) => {
          const next = { ...prev };
          delete next[payload.songKey];
          return next;
        });
        showToast(
          err instanceof Error ? err.message : 'เพิ่มเพลงไม่สำเร็จ กรุณาลองใหม่',
          'error',
          false
        );
      } finally {
        setAddingKeys((prev) => {
          const next = { ...prev };
          delete next[payload.songKey];
          return next;
        });
      }
    },
    [nickname, deviceId, roomCode, room, playing, queued, addingKeys, openNicknameModal, showToast]
  );

  // Execute Queue Mutate (Jump own song or 2-tap safe delete own song)
  const executeQueueMutate = useCallback(
    async (
      action: 'play_next' | 'remove',
      queueItemId: string,
      profileOverride?: GuestProfile
    ) => {
      const activeName = (profileOverride?.name ?? nickname).trim();
      const activeDeviceId = (profileOverride?.deviceId ?? deviceId).trim();

      if (action === 'play_next' && !activeName) {
        openNicknameModal({ type: 'jump', queueItemId });
        return;
      }

      setMutatingItemId(queueItemId);
      setConfirmDeleteId(null);

      try {
        const res = await fetch(`/api/rooms/${encodeURIComponent(roomCode)}/queue`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action,
            queueItemId,
            requestedDeviceId: activeDeviceId || undefined,
            requestedBy: activeName || undefined,
          }),
        });

        const data = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          playing?: QueueItem | null;
          queued?: QueueItem[];
          error?: string;
        };

        if (!res.ok) {
          throw new Error(data.error || 'ไม่สามารถอัปเดตคิวได้');
        }

        lastMutationAtRef.current = Date.now();
        if (Array.isArray(data.queued)) {
          setQueued(data.queued);
          if (data.playing !== undefined) {
            setPlaying(data.playing);
          }
        } else if (action === 'remove') {
          setQueued((prev) => prev.filter((item) => item.id !== queueItemId));
        }

        showToast(
          action === 'remove'
            ? 'ลบเพลงออกจากคิวแล้ว'
            : 'ลัดคิวขึ้นเป็นเพลงถัดไปแล้ว',
          action === 'remove' ? 'info' : 'success',
          false
        );
      } catch (err) {
        showToast(
          err instanceof Error ? err.message : 'ไม่สามารถอัปเดตคิวได้',
          'error',
          false
        );
      } finally {
        setMutatingItemId(null);
      }
    },
    [nickname, deviceId, roomCode, openNicknameModal, showToast]
  );

  // Save nickname from <dialog> and immediately complete any pending song action
  const handleSaveNickname = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = draftNickname.trim();
    if (!cleaned) return;

    const saved = await saveGuestProfile(cleaned, deviceId || undefined);
    setNickname(saved.name);
    setDeviceId(saved.deviceId);
    setDraftNickname(saved.name);

    const pending = pendingActionRef.current;
    pendingActionRef.current = null;
    setHasPendingAction(false);
    setNameModalOpen(false);

    if (pending?.type === 'add') {
      await executeAddSong(pending.payload, saved);
    } else if (pending?.type === 'jump') {
      await executeQueueMutate('play_next', pending.queueItemId, saved);
    } else {
      showToast(`บันทึกชื่อ "${saved.name}" แล้ว`, 'info', false);
    }
  };

  // Search Form Submit: NEVER submits raw text as a broken upload song!
  // Always runs search and blurs input to dismiss mobile keyboard.
  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    searchInputRef.current?.blur();
    setSuggestions([]);
    const trimmed = sourceInput.trim();
    if (trimmed.length >= 2) {
      void runSearch(trimmed, 8, false);
    }
  };

  const handleSelectSuggestion = (term: string) => {
    setSourceInput(term);
    setSuggestions([]);
    searchInputRef.current?.blur();
    void runSearch(term, 8, false);
  };

  const handleRequestDeleteTap = (queueItemId: string) => {
    if (confirmDeleteId === queueItemId) {
      if (confirmDeleteTimerRef.current) clearTimeout(confirmDeleteTimerRef.current);
      void executeQueueMutate('remove', queueItemId);
      return;
    }
    setConfirmDeleteId(queueItemId);
    if (confirmDeleteTimerRef.current) clearTimeout(confirmDeleteTimerRef.current);
    confirmDeleteTimerRef.current = setTimeout(() => {
      setConfirmDeleteId((current) => (current === queueItemId ? null : current));
    }, 4000);
  };

  const handleJumpToSearchTab = () => {
    setMobileTab('search');
    requestAnimationFrame(() => {
      searchInputRef.current?.focus();
    });
  };

  // Shared Now Playing + Up Next Hero Card
  const renderHeroAndMyStrip = (isMobilePlacement: boolean) => {
    const nextSong = queued[0] ?? null;

    return (
      <div className="space-y-2.5">
        {/* Now Playing + Next Up Hero */}
        <section
          aria-label="เพลงที่กำลังเล่น"
          className="overflow-hidden rounded-2xl border border-white/[0.08] bg-[#121216] shadow-lg"
        >
          <div className="p-3.5 sm:p-4">
            <div className="mb-2.5 flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/30 bg-emerald-500/12 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-300">
                <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
                กำลังเล่นอยู่
              </span>
              {playing && isOwnItem(playing) && (
                <span className="rounded-full border border-orange-500/30 bg-orange-500/15 px-2 py-0.5 text-[11px] font-semibold text-orange-300">
                  เพลงของคุณ
                </span>
              )}
            </div>

            {initialLoading ? (
              <div className="flex animate-pulse items-center gap-3">
                <div className="h-14 w-14 shrink-0 rounded-xl bg-white/10" />
                <div className="min-w-0 flex-1 space-y-2">
                  <div className="h-4 w-3/4 rounded bg-white/10" />
                  <div className="h-3 w-1/2 rounded bg-white/10" />
                </div>
              </div>
            ) : playing ? (
              <div className="flex items-center gap-3.5">
                <div className="relative h-14 w-14 shrink-0 overflow-hidden rounded-xl bg-black/70 ring-1 ring-white/10 sm:h-16 sm:w-16">
                  {playing.song.thumbnailUrl ? (
                    /* eslint-disable-next-line @next/next/no-img-element */
                    <img
                      src={playing.song.thumbnailUrl}
                      alt={playing.song.title}
                      loading="lazy"
                      decoding="async"
                      className="h-full w-full object-cover"
                    />
                  ) : (
                    <div className="flex h-full w-full items-center justify-center bg-orange-500/15 text-orange-400">
                      <Disc3 className="h-7 w-7 animate-spin" style={{ animationDuration: '6s' }} />
                    </div>
                  )}
                </div>
                <div className="min-w-0 flex-1">
                  <p className="line-clamp-1 font-display text-base font-bold text-white sm:text-lg">
                    {playing.song.title}
                  </p>
                  <p className="mt-0.5 truncate text-xs text-zinc-400">
                    {playing.song.artist ? `${playing.song.artist} · ` : ''}
                    ขอโดย <span className="font-medium text-zinc-200">{playing.requestedBy}</span>
                  </p>
                </div>
              </div>
            ) : (
              <div className="flex items-center gap-3 py-1">
                <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl bg-white/[0.05] text-zinc-400">
                  <Music2 className="h-6 w-6" />
                </div>
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-semibold text-zinc-200">
                    เวทีพร้อมแล้ว · ยังไม่มีเพลงกำลังเล่น
                  </p>
                  <p className="mt-0.5 text-xs text-zinc-400">
                    เลือกเพลงที่อยากร้องเพื่อเริ่มปาร์ตี้ได้เลย
                  </p>
                </div>
              </div>
            )}
          </div>

          {/* Always-visible Next Up Footer */}
          <div className="flex items-center justify-between gap-2 border-t border-white/[0.06] bg-white/[0.025] px-3.5 py-2.5 sm:px-4">
            {nextSong ? (
              <div className="flex min-w-0 flex-1 items-center gap-2 text-xs">
                <span className="shrink-0 font-semibold text-orange-400">เพลงถัดไป:</span>
                <span className="shrink-0 rounded bg-white/10 px-1.5 py-0.5 font-mono-tech text-[10px] font-bold text-zinc-200">
                  #1
                </span>
                <span className="min-w-0 truncate font-medium text-zinc-100">
                  {nextSong.song.title}
                </span>
                <span className="hidden shrink-0 text-zinc-400 sm:inline">
                  · {nextSong.requestedBy}
                </span>
              </div>
            ) : (
              <p className="text-xs text-zinc-400">
                เพลงถัดไป: <span className="text-zinc-300">คิวว่าง — กดขอเพลงแรกได้เลย</span>
              </p>
            )}
            <span className="shrink-0 rounded-full bg-white/[0.07] px-2 py-0.5 font-mono-tech text-[11px] font-semibold text-zinc-300">
              {queued.length} คิว
            </span>
          </div>
        </section>

        {/* Compact "คิวของคุณ" Strip */}
        {myQueueSummary && (
          <button
            type="button"
            onClick={() => {
              if (isMobilePlacement) setMobileTab('queue');
            }}
            className="flex min-h-[44px] w-full items-center justify-between gap-2 rounded-xl border border-orange-500/30 bg-orange-500/10 px-3.5 py-2 text-left transition-colors hover:bg-orange-500/15"
          >
            <div className="flex min-w-0 items-center gap-2">
              <Mic2 className="h-4 w-4 shrink-0 text-orange-400" />
              <p className="truncate text-xs font-semibold text-orange-100 sm:text-sm">
                {myQueueSummary.playingMine && myQueueSummary.count === 0
                  ? 'เพลงของคุณกำลังเล่นอยู่บนเวที!'
                  : myQueueSummary.firstIndex === 0
                    ? `เพลงของคุณอยู่คิวที่ #1 · เพลงถัดไปเลย!${myQueueSummary.count > 1 ? ` (รวม ${myQueueSummary.count} เพลง)` : ''}`
                    : `เพลงของคุณอยู่คิวที่ #${myQueueSummary.firstIndex + 1} · อีก ${myQueueSummary.firstIndex} เพลง${myQueueSummary.count > 1 ? ` (รวม ${myQueueSummary.count} เพลง)` : ''}`}
              </p>
            </div>
            {isMobilePlacement && mobileTab !== 'queue' && (
              <span className="inline-flex shrink-0 items-center gap-1 text-xs font-bold text-orange-300">
                ดูคิว
                <ArrowRight className="h-3.5 w-3.5" />
              </span>
            )}
          </button>
        )}
      </div>
    );
  };

  // Room Not Found State
  if (roomNotFound) {
    return (
      <main className="flex min-h-screen flex-col items-center justify-center bg-[#0a0a0d] px-4 text-center">
        <div className="w-full max-w-sm rounded-2xl border border-white/[0.08] bg-[#121216] p-6 shadow-2xl">
          <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-2xl bg-rose-500/15 text-rose-400">
            <Music2 className="h-6 w-6" />
          </div>
          <h1 className="font-display text-lg font-bold text-white">ไม่พบห้องคาราโอเกะนี้</h1>
          <p className="mt-1.5 text-sm text-zinc-400">
            รหัสห้อง <span className="font-mono-tech font-bold text-orange-400">{roomCode}</span> อาจปิดไปแล้วหรือสะกดไม่ถูกต้อง
          </p>
          <button
            type="button"
            onClick={() => {
              setRoomNotFound(false);
              setInitialLoading(true);
              void loadQueue(true);
            }}
            className="mt-5 inline-flex min-h-[44px] w-full items-center justify-center rounded-xl bg-[#f97316] px-4 text-sm font-bold text-white hover:bg-[#fb923c]"
          >
            ลองเชื่อมต่ออีกครั้ง
          </button>
        </div>
      </main>
    );
  }

  return (
    <div className="min-h-screen overflow-x-hidden bg-[#0a0a0d] text-zinc-100">
      {/* Sticky Compact Room Header */}
      <header className="sticky top-0 z-30 border-b border-white/[0.08] bg-[#0a0a0d]/92 backdrop-blur-md">
        <div className="mx-auto flex w-full max-w-6xl items-center justify-between gap-2 px-3 py-2.5 sm:px-5">
          {/* Left: Live dot + Room name + Code badge */}
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="relative flex h-2.5 w-2.5 shrink-0" aria-hidden="true">
              <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75" />
              <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-emerald-500" />
            </span>
            <h1 className="truncate font-display text-sm font-bold text-white sm:text-base">
              {room?.name || `ห้องคาราโอเกะ`}
            </h1>
            <span className="shrink-0 rounded-md border border-orange-500/25 bg-orange-500/15 px-2 py-0.5 font-mono-tech text-[11px] font-bold text-orange-400">
              {roomCode}
            </span>
          </div>

          {/* Right: Fairness Pill (when enabled) + Nickname Chip */}
          <div className="flex shrink-0 items-center gap-2">
            {allowGuestReorder && (
              <span
                className={`hidden items-center gap-1 rounded-full border px-2.5 py-1 text-[11px] font-semibold sm:inline-flex ${
                  activeMyJumpSong
                    ? 'border-zinc-700 bg-zinc-800/80 text-zinc-400'
                    : 'border-amber-400/30 bg-amber-500/12 text-amber-300'
                }`}
              >
                <Zap className="h-3 w-3" />
                {activeMyJumpSong ? 'ใช้สิทธิ์ลัดคิวแล้ว' : 'ลัดคิวได้ 1 ครั้ง'}
              </span>
            )}

            <button
              type="button"
              onClick={() => openNicknameModal(null)}
              className={`inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border px-3 text-xs font-semibold transition-colors sm:text-sm ${
                nickname
                  ? 'border-white/[0.12] bg-[#16161c] text-white hover:bg-white/[0.1]'
                  : 'border-orange-500/40 bg-orange-500/15 text-orange-200 hover:bg-orange-500/25'
              }`}
              aria-label={nickname ? `เปลี่ยนชื่อเล่น ปัจจุบันคือ ${nickname}` : 'ตั้งชื่อเล่นของคุณ'}
            >
              <Mic2 className="h-3.5 w-3.5 shrink-0 text-orange-400" />
              <span className="max-w-[96px] truncate sm:max-w-[140px]">
                {nickname || 'ตั้งชื่อ'}
              </span>
            </button>
          </div>
        </div>

        {/* Compact mobile fairness sub-bar only when allowGuestReorder is enabled */}
        {allowGuestReorder && (
          <div className="border-t border-white/[0.05] bg-[#0e0e13] px-3 py-1.5 sm:hidden">
            <div className="mx-auto flex max-w-6xl items-center justify-between text-[11px]">
              <span
                className={`inline-flex items-center gap-1 font-semibold ${
                  activeMyJumpSong ? 'text-zinc-400' : 'text-amber-300'
                }`}
              >
                <Zap className="h-3 w-3" />
                {activeMyJumpSong ? 'ใช้สิทธิ์ลัดคิวแล้ว' : 'ลัดคิวได้ 1 ครั้ง'}
              </span>
              {activeMyJumpSong && (
                <span className="truncate pl-2 text-zinc-500">
                  รอ &ldquo;{activeMyJumpSong.song.title}&rdquo; จบก่อน
                </span>
              )}
            </div>
          </div>
        )}
      </header>

      {/* Main Content */}
      <main className="mx-auto w-full max-w-6xl px-3 pb-28 pt-3 sm:px-5 sm:pt-5 lg:pb-10">
        {/* Mobile Always-Visible Hero + "คิวของคุณ" Strip + Accessible 2-Tab Switcher */}
        <div className="mb-4 space-y-3 lg:hidden">
          {renderHeroAndMyStrip(true)}

          <div
            role="tablist"
            aria-label="สลับดูคิวเพลงและขอเพลง"
            className="grid grid-cols-2 gap-1.5 rounded-2xl border border-white/[0.08] bg-[#121216] p-1"
          >
            <button
              id="tab-queue"
              type="button"
              role="tab"
              aria-selected={mobileTab === 'queue'}
              aria-controls="panel-queue"
              onClick={() => setMobileTab('queue')}
              className={`flex min-h-[44px] items-center justify-center gap-2 rounded-xl text-sm font-bold transition-colors ${
                mobileTab === 'queue'
                  ? 'bg-[#f97316] text-white shadow-sm shadow-orange-500/25'
                  : 'text-zinc-400 hover:bg-white/[0.05] hover:text-zinc-200'
              }`}
            >
              <ListMusic className="h-4 w-4" />
              <span>คิวสด ({queued.length})</span>
            </button>
            <button
              id="tab-search"
              type="button"
              role="tab"
              aria-selected={mobileTab === 'search'}
              aria-controls="panel-search"
              onClick={() => setMobileTab('search')}
              className={`flex min-h-[44px] items-center justify-center gap-2 rounded-xl text-sm font-bold transition-colors ${
                mobileTab === 'search'
                  ? 'bg-[#f97316] text-white shadow-sm shadow-orange-500/25'
                  : 'text-zinc-400 hover:bg-white/[0.05] hover:text-zinc-200'
              }`}
            >
              <Search className="h-4 w-4" />
              <span>ขอเพลง</span>
            </button>
          </div>
        </div>

        {/* Responsive 2-Column Split on Tablet/Desktop (lg:) */}
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-12 lg:items-start">
          {/* LEFT COLUMN (~42%): Desktop Sticky Hero + Live Up Next Queue */}
          <div
            id="panel-queue"
            role="tabpanel"
            aria-labelledby="tab-queue"
            className={`space-y-4 lg:col-span-5 lg:sticky lg:top-[76px] ${
              mobileTab === 'queue' ? 'block' : 'hidden lg:block'
            }`}
          >
            {/* Desktop Hero + My Queue Strip */}
            <div className="hidden lg:block">{renderHeroAndMyStrip(false)}</div>

            {/* Up Next Queue List */}
            <section
              aria-label="รายการคิวเพลงถัดไป"
              className="rounded-2xl border border-white/[0.08] bg-[#121216] p-3.5 sm:p-4"
            >
              <div className="mb-3 flex items-center justify-between gap-2">
                <h2 className="inline-flex items-center gap-2 font-display text-sm font-bold text-white sm:text-base">
                  <ListMusic className="h-4 w-4 text-orange-400" />
                  คิวเพลงถัดไป
                </h2>
                <span className="rounded-full bg-white/[0.06] px-2.5 py-0.5 font-mono-tech text-xs font-semibold text-zinc-300">
                  {queued.length} เพลง
                </span>
              </div>

              {initialLoading ? (
                <div className="space-y-2.5">
                  {[1, 2, 3].map((n) => (
                    <div
                      key={n}
                      className="flex animate-pulse items-center gap-3 rounded-xl bg-white/[0.04] p-2.5"
                    >
                      <div className="h-12 w-12 rounded-xl bg-white/10" />
                      <div className="flex-1 space-y-2">
                        <div className="h-3.5 w-3/4 rounded bg-white/10" />
                        <div className="h-3 w-1/2 rounded bg-white/10" />
                      </div>
                    </div>
                  ))}
                </div>
              ) : queued.length === 0 ? (
                <div className="rounded-xl border border-dashed border-white/[0.1] bg-black/20 px-4 py-8 text-center">
                  <Music2 className="mx-auto mb-2 h-7 w-7 text-zinc-500" />
                  <p className="text-sm font-semibold text-zinc-200">ยังไม่มีเพลงในคิว</p>
                  <p className="mt-1 text-xs text-zinc-400">
                    ค้นหาเพลงโปรดแล้วกดปุ่ม + เพิ่ม เพื่อขึ้นคิว #1 ได้เลย
                  </p>
                  <button
                    type="button"
                    onClick={handleJumpToSearchTab}
                    className="mt-4 inline-flex min-h-[44px] items-center gap-1.5 rounded-xl bg-[#f97316] px-4 text-sm font-bold text-white hover:bg-[#fb923c] lg:hidden"
                  >
                    <Plus className="h-4 w-4" />
                    ขอเพลงแรกเลย
                  </button>
                </div>
              ) : (
                <ul className="studio-scroll space-y-2 lg:max-h-[calc(100vh-340px)] lg:overflow-y-auto lg:pr-1">
                  {queued.map((item, idx) => {
                    const isOptimistic = item.id.startsWith('opt_');
                    const own = isOwnItem(item);
                    const statusBadge = getFriendlySongStatus(item);
                    const showJumpBtn =
                      !isOptimistic &&
                      own &&
                      idx > 0 &&
                      allowGuestReorder &&
                      !activeMyJumpSong &&
                      !item.isPriorityJump;
                    const isConfirmingDelete = !isOptimistic && confirmDeleteId === item.id;
                    const isMutating = mutatingItemId === item.id;

                    return (
                      <li
                        key={item.id}
                        className={`rounded-xl border p-2.5 transition-colors ${
                          own
                            ? 'border-orange-500/25 border-l-2 border-l-orange-500 bg-orange-500/[0.06]'
                            : 'border-white/[0.05] bg-[#18181f]'
                        }`}
                      >
                        <div className="flex items-center gap-2.5 sm:gap-3">
                          {/* Position Badge */}
                          <span
                            className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-lg font-mono-tech text-xs font-bold ${
                              idx === 0
                                ? 'bg-orange-500/20 text-orange-300'
                                : 'bg-white/[0.06] text-zinc-400'
                            }`}
                          >
                            #{idx + 1}
                          </span>

                          {/* Square Rounded Thumbnail */}
                          <div className="h-12 w-12 shrink-0 overflow-hidden rounded-xl bg-black/70 ring-1 ring-white/10">
                            {item.song.thumbnailUrl ? (
                              /* eslint-disable-next-line @next/next/no-img-element */
                              <img
                                src={item.song.thumbnailUrl}
                                alt={item.song.title}
                                loading="lazy"
                                decoding="async"
                                className="h-full w-full object-cover"
                              />
                            ) : (
                              <div className="flex h-full w-full items-center justify-center text-zinc-500">
                                <Music2 className="h-5 w-5" />
                              </div>
                            )}
                          </div>

                          {/* Song Title + Artist + Requester + Friendly Status */}
                          <div className="min-w-0 flex-1">
                            <p className="line-clamp-1 text-sm font-semibold text-white">
                              {item.song.title}
                            </p>
                            <p className="mt-0.5 truncate text-xs text-zinc-400">
                              {item.song.artist ? `${item.song.artist} · ` : ''}
                              ขอโดย {item.requestedBy}
                            </p>
                            <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                              <span
                                className={`inline-flex items-center rounded-md border px-1.5 py-0.5 text-[10px] font-semibold ${statusBadge.className}`}
                              >
                                {statusBadge.label}
                              </span>
                              {own && (
                                <span className="inline-flex items-center rounded-md border border-orange-500/30 bg-orange-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-orange-300">
                                  เพลงของคุณ
                                </span>
                              )}
                              {item.isPriorityJump && (
                                <span className="inline-flex items-center gap-0.5 rounded-md border border-amber-400/30 bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-amber-300">
                                  <Zap className="h-2.5 w-2.5" />
                                  ลัดคิว
                                </span>
                              )}
                            </div>
                          </div>

                          {/* Safe Own-Song Actions (NEVER shown on strangers' songs) */}
                          {own && (
                            <div className="flex shrink-0 items-center gap-1.5">
                              {showJumpBtn && (
                                <button
                                  type="button"
                                  disabled={isMutating}
                                  onClick={() => void executeQueueMutate('play_next', item.id)}
                                  className="inline-flex min-h-[44px] items-center gap-1 rounded-xl border border-amber-400/35 bg-amber-500/12 px-2.5 text-xs font-bold text-amber-300 transition-colors hover:bg-amber-500 hover:text-zinc-950 disabled:opacity-40"
                                  aria-label={`ลัดคิวเพลง ${item.song.title}`}
                                >
                                  {isMutating ? (
                                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                  ) : (
                                    <Zap className="h-3.5 w-3.5" />
                                  )}
                                  <span className="hidden sm:inline">ลัดคิว</span>
                                </button>
                              )}

                              <button
                                type="button"
                                disabled={isOptimistic || isMutating}
                                onClick={() => handleRequestDeleteTap(item.id)}
                                className={`inline-flex min-h-[44px] items-center justify-center gap-1 rounded-xl border px-2.5 text-xs font-bold transition-colors disabled:opacity-40 ${
                                  isConfirmingDelete
                                    ? 'border-rose-500 bg-rose-600 text-white shadow-sm shadow-rose-600/30'
                                    : 'min-w-[44px] border-white/[0.08] bg-white/[0.04] text-zinc-400 hover:border-rose-500/35 hover:bg-rose-500/15 hover:text-rose-300'
                                }`}
                                aria-label={
                                  isConfirmingDelete
                                    ? `ยืนยันลบเพลง ${item.song.title}`
                                    : `ลบเพลง ${item.song.title} ออกจากคิว`
                                }
                              >
                                {isMutating && !showJumpBtn ? (
                                  <Loader2 className="h-4 w-4 animate-spin" />
                                ) : isConfirmingDelete ? (
                                  <span>ยืนยันลบ?</span>
                                ) : (
                                  <Trash2 className="h-4 w-4" />
                                )}
                              </button>
                            </div>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
          </div>

          {/* RIGHT COLUMN (~58%): Search & Request Songs */}
          <div
            id="panel-search"
            role="tabpanel"
            aria-labelledby="tab-search"
            className={`space-y-4 lg:col-span-7 ${
              mobileTab === 'search' ? 'block' : 'hidden lg:block'
            }`}
          >
            {/* Search Box + Autocomplete Chips */}
            <section
              aria-label="ค้นหาและขอเพลง"
              className="rounded-2xl border border-white/[0.08] bg-[#121216] p-3.5 sm:p-4"
            >
              <form onSubmit={handleSearchSubmit} className="space-y-2.5">
                <label
                  htmlFor="guest-song-search"
                  className="block text-xs font-semibold text-zinc-300"
                >
                  ค้นหาชื่อเพลง ศิลปิน หรือวางลิงก์ YouTube
                </label>

                <div className="flex items-center gap-2">
                  <div className="relative min-w-0 flex-1">
                    <Search className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-zinc-400" />
                    <input
                      ref={searchInputRef}
                      id="guest-song-search"
                      type="search"
                      enterKeyHint="search"
                      autoComplete="off"
                      value={sourceInput}
                      onChange={(e) => setSourceInput(e.target.value)}
                      placeholder="เช่น ถ้าเธอรักฉันจริง, Bodyslam..."
                      className="min-h-[46px] w-full rounded-xl border border-white/[0.12] bg-[#0a0a0d] py-2.5 pl-10 pr-11 text-base text-white placeholder:text-zinc-500 focus:border-[#f97316] focus:outline-none [&::-webkit-search-cancel-button]:hidden"
                    />
                    {sourceInput && (
                      <button
                        type="button"
                        onClick={() => {
                          setSourceInput('');
                          setSuggestions([]);
                          setYoutubeProbe(null);
                          searchInputRef.current?.focus();
                        }}
                        aria-label="ล้างคำค้นหา"
                        className="absolute right-0.5 top-1/2 flex h-[44px] w-[44px] -translate-y-1/2 items-center justify-center rounded-lg text-zinc-400 hover:text-white"
                      >
                        <X className="h-4 w-4" />
                      </button>
                    )}
                  </div>

                  <button
                    type="submit"
                    className="inline-flex min-h-[46px] shrink-0 items-center justify-center gap-1.5 rounded-xl bg-[#f97316] px-4 text-sm font-bold text-white shadow-sm shadow-orange-500/20 transition-colors hover:bg-[#fb923c] active:bg-[#ea580c]"
                  >
                    {searching ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <Search className="h-4 w-4" />
                    )}
                    <span>ค้นหา</span>
                  </button>
                </div>
              </form>

              {/* Fast Thai/English Autocomplete Chips */}
              {suggestions.length > 0 && !directUrl && (
                <div className="mt-3 flex flex-wrap gap-1.5" aria-label="คำแนะนำการค้นหา">
                  {suggestions.map((term) => (
                    <button
                      key={term}
                      type="button"
                      onClick={() => handleSelectSuggestion(term)}
                      className="inline-flex min-h-[38px] max-w-full items-center gap-1.5 rounded-full border border-white/[0.08] bg-white/[0.04] px-3 py-1.5 text-xs font-medium text-zinc-200 transition-colors hover:border-orange-500/40 hover:bg-orange-500/12 hover:text-white"
                    >
                      <Search className="h-3 w-3 shrink-0 text-zinc-400" />
                      <span className="truncate">{term}</span>
                    </button>
                  ))}
                </div>
              )}
            </section>

            {/* Direct URL Preview Card (ONLY when a real http(s):// URL is pasted) */}
            {directUrl && (
              <section
                aria-label="ลิงก์เพลงโดยตรง"
                className="rounded-2xl border border-orange-500/35 bg-[#121216] p-4 shadow-lg"
              >
                <div className="mb-3 flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-xs font-bold text-orange-300">
                    <Link2 className="h-4 w-4" />
                    ลิงก์เพลงโดยตรง
                  </span>
                  {youtubeProbe?.cachedSong?.status === 'ready' && (
                    <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/12 px-2 py-0.5 text-[11px] font-semibold text-emerald-300">
                      <Sparkles className="h-3 w-3" />
                      พร้อมร้องทันที
                    </span>
                  )}
                </div>

                <div className="flex items-center gap-3">
                  <div className="h-14 w-20 shrink-0 overflow-hidden rounded-xl bg-black/70 ring-1 ring-white/10">
                    {youtubeProbe?.thumbnailUrl ? (
                      /* eslint-disable-next-line @next/next/no-img-element */
                      <img
                        src={youtubeProbe.thumbnailUrl}
                        alt={youtubeProbe.title}
                        loading="lazy"
                        decoding="async"
                        className="h-full w-full object-cover"
                      />
                    ) : (
                      <div className="flex h-full w-full items-center justify-center text-orange-400">
                        {searching ? (
                          <Loader2 className="h-5 w-5 animate-spin" />
                        ) : (
                          <Link2 className="h-5 w-5" />
                        )}
                      </div>
                    )}
                  </div>

                  <div className="min-w-0 flex-1">
                    <p className="line-clamp-2 text-sm font-bold text-white">
                      {youtubeProbe?.rawTitle || youtubeProbe?.title || directUrl}
                    </p>
                    <p className="mt-0.5 truncate text-xs text-zinc-400">
                      {youtubeProbe?.channel ||
                        youtubeProbe?.artist ||
                        (searching ? 'กำลังดึงข้อมูลเพลง...' : 'พร้อมเพิ่มเข้าคิวจากลิงก์นี้')}
                    </p>
                  </div>
                </div>

                <div className="mt-3.5 flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={Boolean(addingKeys[`url:${directUrl}`])}
                    onClick={() =>
                      void executeAddSong({
                        songKey: `url:${directUrl}`,
                        sourceUrl: youtubeProbe?.sourceUrl || directUrl,
                        songTitle: youtubeProbe?.title || undefined,
                        songArtist: youtubeProbe?.artist || undefined,
                        durationSec: youtubeProbe?.durationSec || undefined,
                        songMode: youtubeProbe?.isKaraokeDirect ? 'karaoke_direct' : 'stem_ai',
                        jumpQueue: false,
                        clearInputAfter: true,
                      })
                    }
                    className="inline-flex min-h-[44px] flex-1 items-center justify-center gap-1.5 rounded-xl bg-[#f97316] px-4 text-sm font-bold text-white shadow-sm shadow-orange-500/20 hover:bg-[#fb923c] disabled:opacity-70"
                  >
                    {addedKeys[`url:${directUrl}`] ? (
                      <Check className="h-4 w-4" />
                    ) : (
                      <Plus className="h-4 w-4" />
                    )}
                    <span>
                      {addedKeys[`url:${directUrl}`] ? 'เข้าคิวแล้ว' : 'เพิ่มลิงก์นี้เข้าคิว'}
                    </span>
                  </button>

                  {canPriorityJumpNow && (
                    <button
                      type="button"
                      disabled={Boolean(addingKeys[`url:${directUrl}`])}
                      onClick={() =>
                        void executeAddSong({
                          songKey: `url:${directUrl}`,
                          sourceUrl: youtubeProbe?.sourceUrl || directUrl,
                          songTitle: youtubeProbe?.title || undefined,
                          songArtist: youtubeProbe?.artist || undefined,
                          durationSec: youtubeProbe?.durationSec || undefined,
                          songMode: youtubeProbe?.isKaraokeDirect ? 'karaoke_direct' : 'stem_ai',
                          jumpQueue: true,
                          clearInputAfter: true,
                        })
                      }
                      className="inline-flex min-h-[44px] shrink-0 items-center justify-center gap-1 rounded-xl border border-amber-400/35 bg-amber-500/12 px-3.5 text-xs font-bold text-amber-300 hover:bg-amber-500 hover:text-zinc-950 disabled:opacity-40"
                    >
                      <Zap className="h-3.5 w-3.5" />
                      <span>ลัดคิว</span>
                    </button>
                  )}
                </div>
              </section>
            )}

            {/* Deduplicated Search Results */}
            {!directUrl && sourceInput.trim().length >= 2 && (
              <section aria-label="ผลการค้นหาเพลง" className="space-y-3">
                <div className="flex items-center justify-between px-1">
                  <h2 className="text-xs font-semibold text-zinc-400">
                    {searching
                      ? 'กำลังค้นหาเพลง...'
                      : `ผลการค้นหา (${unifiedSearchResults.length} เพลง)`}
                  </h2>
                  {searching && <Loader2 className="h-4 w-4 animate-spin text-orange-400" />}
                </div>

                {searching && unifiedSearchResults.length === 0 ? (
                  <div className="space-y-2.5">
                    {[1, 2, 3, 4].map((n) => (
                      <div
                        key={n}
                        className="flex animate-pulse items-center gap-3 rounded-2xl border border-white/[0.06] bg-[#121216] p-3"
                      >
                        <div className="h-14 w-20 shrink-0 rounded-xl bg-white/10" />
                        <div className="flex-1 space-y-2">
                          <div className="h-4 w-3/4 rounded bg-white/10" />
                          <div className="h-3 w-1/2 rounded bg-white/10" />
                        </div>
                        <div className="h-11 w-20 rounded-xl bg-white/10" />
                      </div>
                    ))}
                  </div>
                ) : unifiedSearchResults.length === 0 && hasSearched ? (
                  <div className="rounded-2xl border border-white/[0.08] bg-[#121216] px-4 py-10 text-center">
                    <Search className="mx-auto mb-2 h-7 w-7 text-zinc-500" />
                    <p className="text-sm font-semibold text-zinc-200">
                      ไม่พบเพลงที่ตรงกับ &ldquo;{sourceInput.trim()}&rdquo;
                    </p>
                    <p className="mt-1 text-xs text-zinc-400">
                      ลองพิมพ์ชื่อศิลปินเพิ่ม หรือวางลิงก์ YouTube โดยตรงได้เลย
                    </p>
                  </div>
                ) : (
                  <div className="space-y-2.5">
                    {unifiedSearchResults.map((song) => {
                      const isAdding = Boolean(addingKeys[song.key]);
                      const isAdded =
                        Boolean(addedKeys[song.key]) || queuedSongKeys.has(song.canonicalKey);

                      return (
                        <article
                          key={song.key}
                          className="flex items-center gap-3 rounded-2xl border border-white/[0.08] bg-[#121216] p-2.5 sm:p-3"
                        >
                          {/* Non-interactive Thumbnail (never silently queues on accidental tap) */}
                          <div className="relative h-14 w-20 shrink-0 overflow-hidden rounded-xl bg-black/80 ring-1 ring-white/10 sm:h-16 sm:w-24">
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
                              <div className="flex h-full w-full items-center justify-center text-zinc-500">
                                <Music2 className="h-5 w-5" />
                              </div>
                            )}
                            {song.durationText && (
                              <span className="absolute bottom-1 right-1 rounded bg-black/85 px-1.5 py-0.5 font-mono-tech text-[10px] font-semibold text-white">
                                {song.durationText}
                              </span>
                            )}
                          </div>

                          {/* Song Metadata */}
                          <div className="min-w-0 flex-1">
                            <p className="line-clamp-2 text-sm font-semibold leading-snug text-white">
                              {song.displayTitle}
                            </p>
                            <p className="mt-0.5 truncate text-xs text-zinc-400">
                              {song.subtitle}
                            </p>
                            {song.isReadyCached && (
                              <span className="mt-1 inline-flex items-center gap-1 rounded-md border border-emerald-500/30 bg-emerald-500/12 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-300">
                                <Sparkles className="h-2.5 w-2.5" />
                                พร้อมร้องทันที
                              </span>
                            )}
                          </div>

                          {/* Clear Action Buttons */}
                          <div className="flex shrink-0 items-center gap-1.5">
                            {canPriorityJumpNow && (
                              <button
                                type="button"
                                disabled={isAdding}
                                onClick={() =>
                                  void executeAddSong({
                                    songKey: song.key,
                                    sourceUrl: song.sourceUrl,
                                    songTitle: song.title,
                                    songArtist: song.artist || undefined,
                                    durationSec: song.durationSec || undefined,
                                    songMode: song.isKaraokeDirect ? 'karaoke_direct' : 'stem_ai',
                                    jumpQueue: true,
                                  })
                                }
                                title="ลัดคิวขึ้นเป็นเพลงถัดไป"
                                aria-label={`ลัดคิวเพลง ${song.title}`}
                                className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center gap-1 rounded-xl border border-amber-400/35 bg-amber-500/10 px-2.5 text-xs font-bold text-amber-300 transition-colors hover:bg-amber-500 hover:text-zinc-950 disabled:opacity-40"
                              >
                                <Zap className="h-4 w-4" />
                                <span className="hidden sm:inline">ลัดคิว</span>
                              </button>
                            )}

                            <button
                              type="button"
                              disabled={isAdding}
                              onClick={() =>
                                void executeAddSong({
                                  songKey: song.key,
                                  sourceUrl: song.sourceUrl,
                                  songTitle: song.title,
                                  songArtist: song.artist || undefined,
                                  durationSec: song.durationSec || undefined,
                                  songMode: song.isKaraokeDirect ? 'karaoke_direct' : 'stem_ai',
                                  jumpQueue: false,
                                })
                              }
                              className={`inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl px-3.5 text-sm font-bold transition-colors disabled:opacity-60 sm:px-4 ${
                                isAdded
                                  ? 'border border-emerald-500/35 bg-emerald-500/15 text-emerald-300 hover:bg-emerald-500/25'
                                  : 'bg-[#f97316] text-white shadow-sm shadow-orange-500/20 hover:bg-[#fb923c] active:bg-[#ea580c]'
                              }`}
                            >
                              {isAdded ? (
                                <>
                                  <Check className="h-4 w-4" />
                                  <span>เข้าคิวแล้ว</span>
                                </>
                              ) : (
                                <>
                                  <Plus className="h-4 w-4" />
                                  <span>เพิ่ม</span>
                                </>
                              )}
                            </button>
                          </div>
                        </article>
                      );
                    })}

                    {hasMore && (
                      <button
                        type="button"
                        disabled={loadingMore}
                        onClick={() =>
                          void runSearch(sourceInput, Math.min(24, resultLimit + 8), true)
                        }
                        className="flex min-h-[44px] w-full items-center justify-center gap-1.5 rounded-xl border border-white/[0.1] bg-[#121216] text-xs font-bold text-zinc-200 hover:bg-white/[0.06] disabled:opacity-50"
                      >
                        {loadingMore ? (
                          <Loader2 className="h-4 w-4 animate-spin" />
                        ) : (
                          <ChevronDown className="h-4 w-4" />
                        )}
                        <span>โหลดผลลัพธ์เพิ่มเติม</span>
                      </button>
                    )}
                  </div>
                )}
              </section>
            )}

            {/* Ready Songs Library (when search box is empty) */}
            {!directUrl && sourceInput.trim().length < 2 && (
              <section
                aria-label="คลังเพลงพร้อมร้องทันที"
                className="space-y-3 rounded-2xl border border-white/[0.08] bg-[#121216] p-3.5 sm:p-4"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Sparkles className="h-4 w-4 text-emerald-400" />
                    <h2 className="font-display text-sm font-bold text-white sm:text-base">
                      พร้อมร้องทันที
                    </h2>
                    {readyTotal > 0 && (
                      <span className="rounded-full bg-emerald-500/12 px-2 py-0.5 font-mono-tech text-[11px] font-semibold text-emerald-300">
                        {readyTotal} เพลง
                      </span>
                    )}
                  </div>

                  {readyLibrary.length > 4 && (
                    <input
                      type="search"
                      value={libraryFilter}
                      onChange={(e) => setLibraryFilter(e.target.value)}
                      placeholder="กรองในคลัง..."
                      aria-label="กรองเพลงในคลังพร้อมร้อง"
                      className="min-h-[40px] w-full rounded-xl border border-white/[0.1] bg-[#0a0a0d] px-3 text-base text-white placeholder:text-zinc-500 focus:border-emerald-500/60 focus:outline-none sm:w-48 sm:text-sm"
                    />
                  )}
                </div>

                {readyLibrary.length === 0 ? (
                  <p className="py-6 text-center text-xs text-zinc-400">
                    พิมพ์ชื่อเพลงหรือศิลปินในช่องค้นหาด้านบนเพื่อเริ่มขอเพลงได้เลย
                  </p>
                ) : filteredReadyLibrary.length === 0 ? (
                  <p className="py-6 text-center text-xs text-zinc-400">
                    ไม่พบ &ldquo;{libraryFilter}&rdquo; ในคลังพร้อมร้อง ลองค้นหาจากช่องด้านบนดูนะ
                  </p>
                ) : (
                  <div className="space-y-2">
                    {filteredReadyLibrary.map((song) => {
                      const songKey = song.canonicalKey || song.id;
                      const isAdding = Boolean(addingKeys[songKey]);
                      const isAdded =
                        Boolean(addedKeys[songKey]) ||
                        queuedSongKeys.has(song.canonicalKey) ||
                        queuedSongKeys.has(song.id);
                      const durText = formatDuration(song.durationSec);

                      return (
                        <article
                          key={song.id}
                          className="flex items-center gap-3 rounded-xl border border-white/[0.07] bg-[#18181f] p-2.5"
                        >
                          <div className="relative h-12 w-16 shrink-0 overflow-hidden rounded-lg bg-black/80 ring-1 ring-white/10 sm:h-14 sm:w-20">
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
                              <div className="flex h-full w-full items-center justify-center text-zinc-500">
                                <Music2 className="h-5 w-5" />
                              </div>
                            )}
                            {durText && (
                              <span className="absolute bottom-1 right-1 rounded bg-black/85 px-1 py-0.5 font-mono-tech text-[10px] font-semibold text-white">
                                {durText}
                              </span>
                            )}
                          </div>

                          <div className="min-w-0 flex-1">
                            <p className="line-clamp-1 text-sm font-semibold text-white">
                              {song.title}
                            </p>
                            <p className="mt-0.5 truncate text-xs text-zinc-400">
                              {song.artist || 'ไม่ระบุศิลปิน'}
                            </p>
                          </div>

                          <div className="flex shrink-0 items-center gap-1.5">
                            {canPriorityJumpNow && (
                              <button
                                type="button"
                                disabled={isAdding}
                                onClick={() =>
                                  void executeAddSong({
                                    songKey,
                                    sourceUrl: song.youtubeId
                                      ? `https://www.youtube.com/watch?v=${song.youtubeId}`
                                      : song.title,
                                    songTitle: song.title,
                                    songArtist: song.artist || undefined,
                                    durationSec: song.durationSec || undefined,
                                    songMode: song.isKaraokeDirect ? 'karaoke_direct' : 'stem_ai',
                                    jumpQueue: true,
                                  })
                                }
                                title="ลัดคิวขึ้นเป็นเพลงถัดไป"
                                aria-label={`ลัดคิวเพลง ${song.title}`}
                                className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center gap-1 rounded-xl border border-amber-400/35 bg-amber-500/10 px-2.5 text-xs font-bold text-amber-300 transition-colors hover:bg-amber-500 hover:text-zinc-950 disabled:opacity-40"
                              >
                                <Zap className="h-4 w-4" />
                                <span className="hidden sm:inline">ลัดคิว</span>
                              </button>
                            )}

                            <button
                              type="button"
                              disabled={isAdding}
                              onClick={() =>
                                void executeAddSong({
                                  songKey,
                                  sourceUrl: song.youtubeId
                                    ? `https://www.youtube.com/watch?v=${song.youtubeId}`
                                    : song.title,
                                  songTitle: song.title,
                                  songArtist: song.artist || undefined,
                                  durationSec: song.durationSec || undefined,
                                  songMode: song.isKaraokeDirect ? 'karaoke_direct' : 'stem_ai',
                                  jumpQueue: false,
                                })
                              }
                              className={`inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl px-3.5 text-sm font-bold transition-colors disabled:opacity-60 sm:px-4 ${
                                isAdded
                                  ? 'border border-emerald-500/35 bg-emerald-500/15 text-emerald-300 hover:bg-emerald-500/25'
                                  : 'bg-[#f97316] text-white shadow-sm shadow-orange-500/20 hover:bg-[#fb923c] active:bg-[#ea580c]'
                              }`}
                            >
                              {isAdded ? (
                                <>
                                  <Check className="h-4 w-4" />
                                  <span>เข้าคิวแล้ว</span>
                                </>
                              ) : (
                                <>
                                  <Plus className="h-4 w-4" />
                                  <span>เพิ่ม</span>
                                </>
                              )}
                            </button>
                          </div>
                        </article>
                      );
                    })}

                    {readyHasMore && !libraryFilter.trim() && (
                      <button
                        type="button"
                        disabled={loadingMoreLibrary}
                        onClick={() => void loadReadyLibrary(readyLibrary.length, true)}
                        className="flex min-h-[44px] w-full items-center justify-center gap-1.5 rounded-xl border border-white/[0.1] bg-white/[0.03] text-xs font-bold text-emerald-300 hover:bg-emerald-500/10 disabled:opacity-50"
                      >
                        {loadingMoreLibrary ? (
                          <Loader2 className="h-4 w-4 animate-spin" />
                        ) : (
                          <ChevronDown className="h-4 w-4" />
                        )}
                        <span>ดูเพลงพร้อมร้องเพิ่ม</span>
                      </button>
                    )}
                  </div>
                )}
              </section>
            )}
          </div>
        </div>
      </main>

      {/* Mobile Floating Primary CTA "+ ขอเพลง" on Queue Tab */}
      {mobileTab === 'queue' && (
        <div className="fixed bottom-5 right-4 z-30 lg:hidden">
          <button
            type="button"
            onClick={handleJumpToSearchTab}
            className="inline-flex min-h-[50px] items-center gap-2 rounded-full bg-[#f97316] px-5 text-sm font-bold text-white shadow-xl shadow-orange-500/35 transition-transform active:scale-95 hover:bg-[#fb923c]"
          >
            <Plus className="h-5 w-5" />
            <span>ขอเพลง</span>
          </button>
        </div>
      )}

      {/* Floating Bottom Toast */}
      {toast && (
        <div
          role="status"
          aria-live="polite"
          className={`fixed inset-x-3 z-40 sm:inset-x-auto sm:right-5 sm:max-w-md ${
            mobileTab === 'queue' ? 'bottom-20 lg:bottom-5' : 'bottom-4'
          }`}
        >
          <div
            className={`flex items-center justify-between gap-3 rounded-2xl border px-4 py-3 shadow-2xl backdrop-blur-md ${
              toast.tone === 'error'
                ? 'border-rose-500/40 bg-rose-950/95 text-rose-100'
                : toast.tone === 'success'
                  ? 'border-emerald-500/35 bg-[#121a17]/95 text-emerald-100'
                  : 'border-white/15 bg-[#18181f]/95 text-zinc-100'
            }`}
          >
            <p className="min-w-0 flex-1 text-sm font-medium leading-snug">{toast.message}</p>
            <div className="flex shrink-0 items-center gap-1.5">
              {toast.showViewQueue && mobileTab === 'search' && (
                <button
                  type="button"
                  onClick={() => {
                    setMobileTab('queue');
                    setToast(null);
                  }}
                  className="inline-flex min-h-[38px] items-center gap-1 rounded-xl bg-white/12 px-3 text-xs font-bold text-white hover:bg-white/20 lg:hidden"
                >
                  <span>ดูคิว</span>
                  <ArrowRight className="h-3.5 w-3.5" />
                </button>
              )}
              <button
                type="button"
                onClick={() => setToast(null)}
                aria-label="ปิดการแจ้งเตือน"
                className="flex h-9 w-9 items-center justify-center rounded-lg text-white/70 hover:bg-white/10 hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Native <dialog> Nickname Modal (Zero-Friction Deferred Entry) */}
      <dialog
        ref={nameDialogRef}
        onCancel={(e) => {
          e.preventDefault();
          closeNicknameModal();
        }}
        onClick={(e) => {
          if (e.target === nameDialogRef.current) {
            closeNicknameModal();
          }
        }}
        className="studio-dialog !max-w-md !rounded-2xl !border-white/[0.12] !bg-[#121216]"
      >
        <form onSubmit={handleSaveNickname} className="space-y-4 p-5 sm:p-6">
          <div className="flex items-start justify-between gap-3">
            <div>
              <h2 className="font-display text-lg font-bold text-white">
                {nickname ? 'เปลี่ยนชื่อเล่นของคุณ' : 'ตั้งชื่อเล่นก่อนส่งเพลง'}
              </h2>
              <p className="mt-1 text-xs text-zinc-400">
                เพื่อให้เพื่อนๆ และหน้าจอหลักรู้ว่าใครเป็นคนขอเพลงนี้
              </p>
            </div>
            <button
              type="button"
              onClick={closeNicknameModal}
              aria-label="ปิดหน้าต่าง"
              className="flex h-[44px] w-[44px] -mr-2 -mt-2 items-center justify-center rounded-xl text-zinc-400 hover:bg-white/[0.08] hover:text-white"
            >
              <X className="h-5 w-5" />
            </button>
          </div>

          {/* 1-Tap Preset Nickname Chips */}
          <div className="flex flex-wrap gap-1.5">
            {NICKNAME_PRESETS.map((preset) => (
              <button
                key={preset}
                type="button"
                onClick={() => setDraftNickname(preset)}
                className={`min-h-[38px] rounded-full border px-3 text-xs font-semibold transition-colors ${
                  draftNickname.trim() === preset
                    ? 'border-orange-500 bg-orange-500/20 text-orange-200'
                    : 'border-white/[0.1] bg-white/[0.04] text-zinc-300 hover:border-orange-500/40 hover:text-white'
                }`}
              >
                {preset}
              </button>
            ))}
          </div>

          <div>
            <label
              htmlFor="guest-nickname-input"
              className="mb-1.5 block text-xs font-semibold text-zinc-300"
            >
              ชื่อเล่นของคุณ
            </label>
            <input
              ref={nameInputRef}
              id="guest-nickname-input"
              type="text"
              required
              maxLength={28}
              value={draftNickname}
              onChange={(e) => setDraftNickname(e.target.value)}
              placeholder="เช่น ต้น, มายด์, โต๊ะ 2"
              className="min-h-[46px] w-full rounded-xl border border-white/[0.14] bg-[#0a0a0d] px-4 py-2.5 text-base text-white placeholder:text-zinc-500 focus:border-[#f97316] focus:outline-none"
            />
          </div>

          <div className="flex items-center gap-2 pt-1">
            <button
              type="button"
              onClick={closeNicknameModal}
              className="inline-flex min-h-[44px] flex-1 items-center justify-center rounded-xl border border-white/[0.1] bg-white/[0.04] px-4 text-sm font-semibold text-zinc-300 hover:bg-white/[0.08]"
            >
              ยกเลิก
            </button>
            <button
              type="submit"
              disabled={!draftNickname.trim()}
              className="inline-flex min-h-[44px] flex-[2] items-center justify-center rounded-xl bg-[#f97316] px-4 text-sm font-bold text-white shadow-sm shadow-orange-500/25 hover:bg-[#fb923c] disabled:opacity-40"
            >
              {hasPendingAction ? 'บันทึกและส่งเพลงเลย' : 'บันทึกชื่อเล่น'}
            </button>
          </div>
        </form>
      </dialog>
    </div>
  );
}
