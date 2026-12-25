'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useParams } from 'next/navigation';
import {
  CheckCircle2,
  ChevronDown,
  CornerDownRight,
  Edit3,
  ListMusic,
  Loader2,
  Plus,
  Radio,
  Search,
  Trash2,
  User,
} from 'lucide-react';
import {
  getGuestProfile,
  saveGuestProfile,
} from '@/lib/cache/guest-profile-idb';
import type { QueueItem, QueueMode, RoomRecord, SlimQueueSong } from '@/lib/types';
import type { YouTubeSearchItem } from '@/lib/youtube-search';

interface GuestQueuePayload {
  room: RoomRecord;
  playing: QueueItem | null;
  queued: QueueItem[];
  wishlistCount: number;
}

export default function GuestJoinPage() {
  const params = useParams<{ roomCode: string }>();
  const roomCode = (params.roomCode || '').toUpperCase();
  const abortRef = useRef<AbortController | null>(null);

  const [room, setRoom] = useState<RoomRecord | null>(null);
  const [playing, setPlaying] = useState<QueueItem | null>(null);
  const [queued, setQueued] = useState<QueueItem[]>([]);

  // IndexedDB Guest Name + DeviceId Profile (enforces 1-person = 1 active priority jump!)
  const [profileReady, setProfileReady] = useState(false);
  const [nickname, setNickname] = useState('');
  const [deviceId, setDeviceId] = useState('');
  const [draftNickname, setDraftNickname] = useState('');
  const [editingName, setEditingName] = useState(false);

  const [sourceInput, setSourceInput] = useState('');
  const [resultLimit, setResultLimit] = useState(8);
  const [hasMore, setHasMore] = useState(false);
  const [selectedUrl, setSelectedUrl] = useState('');
  const [selectedDurationSec, setSelectedDurationSec] = useState(0);
  const [title, setTitle] = useState('');
  const [artist, setArtist] = useState('');
  const [mode, setMode] = useState<QueueMode>('stem_ai');

  const [searching, setSearching] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [cachedMatches, setCachedMatches] = useState<SlimQueueSong[]>([]);
  const [youtubeResults, setYoutubeResults] = useState<YouTubeSearchItem[]>([]);
  const [readyLibrary, setReadyLibrary] = useState<SlimQueueSong[]>([]);
  const [readyTotal, setReadyTotal] = useState(0);
  const [readyHasMore, setReadyHasMore] = useState(false);
  const [loadingMoreLibrary, setLoadingMoreLibrary] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadReadyLibrary = useCallback(async (offset = 0, append = false) => {
    if (append) setLoadingMoreLibrary(true);
    try {
      const res = await fetch(`/api/songs/library?limit=8&offset=${offset}`);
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
      // ignore transient errors
    } finally {
      setLoadingMoreLibrary(false);
    }
  }, []);

  useEffect(() => {
    void loadReadyLibrary(0, false);
  }, [loadReadyLibrary]);

  // Load saved Guest name from IndexedDB on first mount
  useEffect(() => {
    let active = true;
    void getGuestProfile().then((profile) => {
      if (!active) return;
      if (profile?.name) {
        setNickname(profile.name);
        setDeviceId(profile.deviceId);
        setDraftNickname(profile.name);
        setEditingName(false);
      } else {
        setEditingName(true);
      }
      setProfileReady(true);
    });
    return () => {
      active = false;
    };
  }, []);

  const handleSaveNickname = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = draftNickname.trim();
    if (!cleaned) return;
    const saved = await saveGuestProfile(cleaned, deviceId || undefined);
    setNickname(saved.name);
    setDeviceId(saved.deviceId);
    setDraftNickname(saved.name);
    setEditingName(false);
  };

  // Edge-cached queue refresh — automatically pauses when phone screen is off / backgrounded!
  const loadQueue = useCallback(async () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    try {
      const res = await fetch(`/api/rooms/${encodeURIComponent(roomCode)}/queue`);
      if (!res.ok) {
        setError('ไม่พบห้องคาราโอเกะนี้ กรุณาตรวจสอบรหัสห้อง');
        return;
      }
      const data = (await res.json()) as GuestQueuePayload;
      setError(null);
      setRoom(data.room);
      setPlaying(data.playing);
      setQueued(data.queued);
    } catch {
      // ignore offline jitter
    }
  }, [roomCode]);

  useEffect(() => {
    void loadQueue();
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') {
        void loadQueue();
      }
    }, 3500);

    const onVisChange = () => {
      if (document.visibilityState === 'visible') {
        void loadQueue();
      }
    };
    document.addEventListener('visibilitychange', onVisChange);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisChange);
    };
  }, [loadQueue]);

  const runSearch = useCallback(async (q: string, limit = 8, isMore = false) => {
    const trimmed = q.trim();
    if (trimmed.length < 2) {
      setCachedMatches([]);
      setYoutubeResults([]);
      setHasMore(false);
      return;
    }
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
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
      setHasMore(Boolean(data.hasMore));
      setResultLimit(limit);
      if (data.youtubeProbe) {
        setSelectedUrl(data.youtubeProbe.sourceUrl);
        setSelectedDurationSec(data.youtubeProbe.durationSec);
        setTitle(data.youtubeProbe.title);
        setArtist(data.youtubeProbe.artist);
        setMode(data.youtubeProbe.isKaraokeDirect ? 'karaoke_direct' : 'stem_ai');
      }
    } catch {
      // ignore aborted or network error
    } finally {
      if (!ctrl.signal.aborted) {
        setSearching(false);
        setLoadingMore(false);
      }
    }
  }, []);

  useEffect(() => {
    if (sourceInput.trim().length < 2) {
      setCachedMatches([]);
      setYoutubeResults([]);
      setHasMore(false);
      return;
    }
    const t = setTimeout(() => void runSearch(sourceInput, 8, false), 450);
    return () => clearTimeout(t);
  }, [sourceInput, runSearch]);

  const submitSongPayload = async (payload: {
    sourceUrl: string;
    songTitle?: string;
    songArtist?: string;
    durationSec?: number;
    songMode: QueueMode;
    jumpQueue?: boolean;
  }) => {
    setSubmitting(true);
    setFeedback(null);
    setError(null);
    try {
      const res = await fetch(`/api/rooms/${encodeURIComponent(roomCode)}/queue`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sourceInput: payload.sourceUrl,
          title: payload.songTitle || undefined,
          artist: payload.songArtist || undefined,
          durationSec: payload.durationSec || undefined,
          requestedBy: nickname.trim() || 'Guest',
          requestedDeviceId: deviceId || undefined,
          modeOverride: payload.songMode,
          playNext: Boolean(payload.jumpQueue),
        }),
      });
      const data = (await res.json()) as { deduplicatedCacheHit?: boolean; error?: string };
      if (!res.ok) throw new Error(data.error || 'เพิ่มเพลงไม่สำเร็จ');

      setSourceInput('');
      setSelectedUrl('');
      setSelectedDurationSec(0);
      setTitle('');
      setArtist('');
      setYoutubeResults([]);
      setCachedMatches([]);
      setHasMore(false);
      setFeedback(
        payload.jumpQueue
          ? 'ลัดคิวให้แล้ว! (รอเพลงนี้เล่นจบจึงจะใช้สิทธิ์ลัดคิวใหม่ได้)'
          : data.deduplicatedCacheHit
            ? 'เพิ่มเข้าคิวแล้ว! (มีไฟล์แคชพร้อมเล่นทันทีพร้อม MV)'
            : 'เพิ่มเข้าคิวแล้ว! ระบบกำลังเตรียมเพลงในพื้นหลัง'
      );
      await loadQueue();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'เพิ่มเพลงไม่สำเร็จ');
    } finally {
      setSubmitting(false);
    }
  };

  const handleAddSong = async (e: React.FormEvent) => {
    e.preventDefault();
    const target = selectedUrl || sourceInput.trim();
    if (!target) return;
    await submitSongPayload({
      sourceUrl: target,
      songTitle: title.trim() || undefined,
      songArtist: artist.trim() || undefined,
      durationSec: selectedDurationSec || undefined,
      songMode: mode,
      jumpQueue: false,
    });
  };

  const handleGuestMutate = async (action: 'play_next' | 'remove', queueItemId: string) => {
    setError(null);
    setFeedback(null);
    const res = await fetch(`/api/rooms/${encodeURIComponent(roomCode)}/queue`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action,
        queueItemId,
        requestedDeviceId: deviceId || undefined,
        requestedBy: nickname.trim() || 'Guest',
      }),
    });
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    if (res.ok) {
      setFeedback(
        action === 'remove'
          ? 'ลบออกจากคิวแล้ว'
          : 'ลัดคิวเรียบร้อย! (รอเพลงนี้เล่นจบจึงจะลัดคิวใหม่ได้)'
      );
      await loadQueue();
    } else if (data.error) {
      setError(data.error);
    }
  };

  // Detect if this friend already has an active priority-jumped song (queued or playing)
  const normalizedName = nickname.trim().toLowerCase();
  const activeMyJumpSong =
    [playing, ...queued].find((item): item is QueueItem => {
      if (!item || !item.isPriorityJump) return false;
      if (deviceId && item.requestedDeviceId && item.requestedDeviceId === deviceId) return true;
      if (normalizedName && item.requestedBy.trim().toLowerCase() === normalizedName) return true;
      return false;
    }) ?? null;

  // First-time QR Scan Name Prompt (remembered in IndexedDB; switchable anytime!)
  if (profileReady && editingName) {
    return (
      <main className="mx-auto flex min-h-screen max-w-md flex-col justify-center px-4 py-8">
        <form
          onSubmit={handleSaveNickname}
          className="space-y-4 rounded-3xl border border-[#ff5a1f]/40 bg-[#131722] p-6 shadow-2xl"
        >
          <div className="flex items-center justify-between">
            <span className="inline-flex items-center gap-2 font-display text-sm font-bold text-[#ff8c3a]">
              <Radio className="h-4 w-4" />
              ห้อง {roomCode}
            </span>
            {nickname && (
              <button
                type="button"
                onClick={() => setEditingName(false)}
                className="text-xs text-slate-400 hover:text-white"
              >
                ใช้ชื่อเดิม ({nickname})
              </button>
            )}
          </div>

          <div>
            <h1 className="font-display text-2xl font-bold text-white">
              พิมพ์ชื่อของคุณก่อนขอเพลง
            </h1>
            <p className="mt-1 text-xs text-slate-400">
              ระบบจะจำชื่อนี้ไว้ในเครื่อง (IndexedDB) เพื่อให้หน้าจอ Host รู้ว่าใครเป็นคนขอเพลง และสามารถเปลี่ยนชื่อใหม่ได้ทุกเมื่อ
            </p>
          </div>

          <div>
            <label htmlFor="guest-welcome-name" className="mb-1.5 block text-xs font-semibold text-slate-300">
              ชื่อเล่นของคุณ
            </label>
            <input
              id="guest-welcome-name"
              type="text"
              autoFocus
              required
              maxLength={28}
              value={draftNickname}
              onChange={(e) => setDraftNickname(e.target.value)}
              placeholder="เช่น ต้น, มายด์, โต๊ะ 2"
              className="w-full rounded-xl border border-white/15 bg-black/40 px-4 py-3 text-base text-white focus:border-[#ff5a1f] focus:outline-none"
            />
          </div>

          <button
            type="submit"
            disabled={!draftNickname.trim()}
            className="w-full rounded-xl bg-gradient-to-r from-[#ff5a1f] to-[#ff7a2f] py-3 text-sm font-bold text-white shadow-lg shadow-[#ff5a1f]/30 disabled:opacity-40"
          >
            เข้าสู่ห้องคาราโอเกะ
          </button>
        </form>
      </main>
    );
  }

  return (
    <main className="mx-auto min-h-screen max-w-2xl px-4 py-5">
      {/* Header with Room on Left + Remembered Guest Name & Rename Button on Top-Right */}
      <header className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-white/10 bg-[#131722] px-4 py-3">
        <div>
          <div className="flex items-center gap-2">
            <Radio className="h-4 w-4 text-[#ff5a1f]" />
            <h1 className="font-display text-base font-bold text-white">
              {room?.name || `ห้อง ${roomCode}`}
            </h1>
            <span className="rounded-md bg-[#ff5a1f]/20 px-2 py-0.5 font-mono-tech text-[11px] font-bold text-[#ff8c3a]">
              {roomCode}
            </span>
          </div>
          <p className="text-[11px] text-slate-400">ค้นหาเพลง YouTube &amp; คลังเพลง</p>
        </div>

        <button
          type="button"
          onClick={() => {
            setDraftNickname(nickname);
            setEditingName(true);
          }}
          className="inline-flex items-center gap-1.5 rounded-xl border border-white/15 bg-white/8 px-3 py-1.5 text-xs font-semibold text-white hover:bg-white/15"
          title="เปลี่ยนชื่อผู้ขอเพลง"
        >
          <User className="h-3.5 w-3.5 text-[#ff8c3a]" />
          <span>{nickname || 'Guest'}</span>
          <Edit3 className="h-3 w-3 text-slate-400" />
        </button>
      </header>

      <form
        onSubmit={handleAddSong}
        className="mb-5 space-y-4 rounded-2xl border border-white/10 bg-[#131722] p-4 shadow-xl"
      >
        <div>
          <label htmlFor="guest-source" className="mb-1.5 block text-xs font-semibold text-slate-300">
            ค้นหาชื่อเพลง / ศิลปิน หรือวางลิงก์ YouTube
          </label>
          <div className="relative">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
            <input
              id="guest-source"
              type="text"
              value={sourceInput}
              onChange={(e) => {
                setSourceInput(e.target.value);
                setSelectedUrl('');
              }}
              placeholder="เช่น ถ้าเธอรักฉันจริง"
              className="w-full rounded-xl border border-white/15 bg-black/40 py-2.5 pl-9 pr-3 text-sm text-white focus:border-[#ff5a1f] focus:outline-none"
            />
          </div>
        </div>

        {activeMyJumpSong && (
          <div className="rounded-xl border border-amber-400/35 bg-amber-500/12 px-3 py-2 text-xs text-amber-200">
            คุณใช้สิทธิ์ลัดคิวแล้ว (เพลง &ldquo;{activeMyJumpSong.song.title}&rdquo; •{' '}
            {activeMyJumpSong.status === 'playing' ? 'กำลังเล่นอยู่' : 'รอคิว'}) —
            รอให้เพลงนี้เล่นจบก่อนจึงจะกดลัดคิวใหม่ได้ (แต่ยังกดชื่อเพลงเพิ่มเข้าคิวปกติได้ไม่จำกัด)
          </div>
        )}

        {/* Ready Songs Library Upfront when search box is empty */}
        {sourceInput.trim().length < 2 && readyLibrary.length > 0 && (
          <div className="space-y-2.5 rounded-xl border border-emerald-400/25 bg-emerald-500/8 p-3">
            <p className="inline-flex items-center gap-1.5 text-xs font-bold text-emerald-200">
              <CheckCircle2 className="h-4 w-4 text-emerald-300" />
              เพลงพร้อมร้องทันที ({readyTotal}) • กดชื่อเพลงเพื่อเพิ่มคิว
            </p>
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              {readyLibrary.map((s) => (
                <div
                  key={s.id}
                  className="flex items-center justify-between gap-2 rounded-xl border border-white/10 bg-[#131722] p-2"
                >
                  <button
                    type="button"
                    disabled={submitting}
                    onClick={() =>
                      void submitSongPayload({
                        sourceUrl: s.youtubeId
                          ? `https://www.youtube.com/watch?v=${s.youtubeId}`
                          : s.title,
                        songTitle: s.title,
                        songArtist: s.artist,
                        durationSec: s.durationSec,
                        songMode: s.isKaraokeDirect ? 'karaoke_direct' : 'stem_ai',
                        jumpQueue: false,
                      })
                    }
                    className="group flex min-w-0 flex-1 items-center gap-2 text-left disabled:opacity-50"
                  >
                    {s.thumbnailUrl && (
                      /* eslint-disable-next-line @next/next/no-img-element */
                      <img
                        src={s.thumbnailUrl}
                        alt={s.title}
                        className="h-11 w-16 shrink-0 rounded-lg object-cover"
                      />
                    )}
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-xs font-bold text-white group-hover:text-emerald-300">
                        {s.title}
                      </p>
                      <p className="truncate text-xs text-slate-400">
                        {s.artist || 'ไม่ระบุศิลปิน'} • {s.audioFormat.toUpperCase()}
                      </p>
                    </div>
                  </button>
                  <button
                    type="button"
                    disabled={submitting || Boolean(activeMyJumpSong)}
                    title={
                      activeMyJumpSong
                        ? `ใช้สิทธิ์ลัดคิวไปแล้ว รอ "${activeMyJumpSong.song.title}" เล่นจบก่อน`
                        : 'ลัดคิวขึ้นเป็นเพลงถัดไป (1 คน / 1 คิว)'
                    }
                    onClick={() =>
                      void submitSongPayload({
                        sourceUrl: s.youtubeId
                          ? `https://www.youtube.com/watch?v=${s.youtubeId}`
                          : s.title,
                        songTitle: s.title,
                        songArtist: s.artist,
                        durationSec: s.durationSec,
                        songMode: s.isKaraokeDirect ? 'karaoke_direct' : 'stem_ai',
                        jumpQueue: true,
                      })
                    }
                    className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-amber-400/35 bg-amber-500/18 px-2.5 py-1.5 text-xs font-bold text-amber-200 hover:bg-amber-500 hover:text-slate-950 disabled:opacity-35"
                  >
                    <CornerDownRight className="h-3.5 w-3.5" />
                    ลัดคิว
                  </button>
                </div>
              ))}
            </div>
            {readyHasMore && (
              <button
                type="button"
                disabled={loadingMoreLibrary}
                onClick={() => void loadReadyLibrary(readyLibrary.length, true)}
                className="flex w-full items-center justify-center gap-1.5 rounded-xl border border-emerald-400/30 bg-black/25 py-2 text-xs font-bold text-emerald-200 hover:bg-emerald-500/15 disabled:opacity-50"
              >
                {loadingMoreLibrary ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <ChevronDown className="h-3.5 w-3.5" />
                )}
                ดูเพลงในคลังเพิ่ม
              </button>
            )}
          </div>
        )}

        {/* Cached Library Hits First */}
        {cachedMatches.length > 0 && (
          <div className="space-y-2 rounded-xl border border-emerald-400/25 bg-emerald-500/8 p-3">
            <p className="inline-flex items-center gap-1 text-xs font-bold text-emerald-300">
              <CheckCircle2 className="h-3.5 w-3.5" />
              มีในคลังพร้อมเล่นทันที:
            </p>
            {cachedMatches.map((s) => (
              <div
                key={s.id}
                className="flex items-center justify-between gap-2 rounded-lg bg-[#131722] p-2 text-xs"
              >
                <button
                  type="button"
                  disabled={submitting}
                  onClick={() =>
                    void submitSongPayload({
                      sourceUrl: s.youtubeId
                        ? `https://www.youtube.com/watch?v=${s.youtubeId}`
                        : s.title,
                      songTitle: s.title,
                      songArtist: s.artist,
                      durationSec: s.durationSec,
                      songMode: s.isKaraokeDirect ? 'karaoke_direct' : 'stem_ai',
                      jumpQueue: false,
                    })
                  }
                  className="group min-w-0 flex-1 text-left"
                >
                  <p className="truncate font-semibold text-white group-hover:text-emerald-300">
                    {s.title}
                  </p>
                  <p className="truncate text-[11px] text-slate-400">
                    {s.artist} • {s.audioFormat.toUpperCase()} • กดเพื่อเพิ่มคิว
                  </p>
                </button>
                <button
                  type="button"
                  disabled={submitting || Boolean(activeMyJumpSong)}
                  onClick={() =>
                    void submitSongPayload({
                      sourceUrl: s.youtubeId
                        ? `https://www.youtube.com/watch?v=${s.youtubeId}`
                        : s.title,
                      songTitle: s.title,
                      songArtist: s.artist,
                      durationSec: s.durationSec,
                      songMode: s.isKaraokeDirect ? 'karaoke_direct' : 'stem_ai',
                      jumpQueue: true,
                    })
                  }
                  className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-amber-400/35 bg-amber-500/18 px-2.5 py-1.5 text-xs font-bold text-amber-200 hover:bg-amber-500 hover:text-slate-950 disabled:opacity-35"
                >
                  <CornerDownRight className="h-3.5 w-3.5" />
                  ลัดคิว
                </button>
              </div>
            ))}
          </div>
        )}

        {/* Full-Width YouTube Cards (Single Page Scroll, Large Thumbnails + Title Underneath) */}
        {(searching || youtubeResults.length > 0) && (
          <div className="space-y-3">
            <div className="flex items-center justify-between text-xs text-slate-400">
              <span>ผลลัพธ์จาก YouTube ({youtubeResults.length} คลิป)</span>
              {searching && (
                <span className="inline-flex items-center gap-1 text-cyan-300">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" /> กำลังค้นหา...
                </span>
              )}
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {youtubeResults.map((item) => (
                <article
                  key={item.youtubeId}
                  className="group flex flex-col overflow-hidden rounded-2xl border border-white/10 bg-[#0e121b]"
                >
                  <button
                    type="button"
                    disabled={submitting}
                    onClick={() =>
                      void submitSongPayload({
                        sourceUrl: item.sourceUrl,
                        songTitle: item.title,
                        songArtist: item.artist,
                        durationSec: item.durationSec,
                        songMode: item.isKaraokeDirect ? 'karaoke_direct' : 'stem_ai',
                        jumpQueue: false,
                      })
                    }
                    className="flex flex-1 flex-col text-left disabled:opacity-60"
                  >
                    <div className="relative aspect-video w-full bg-black">
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img
                        src={item.thumbnailUrl}
                        alt={item.rawTitle}
                        className="h-full w-full object-cover"
                      />
                      {item.durationText && (
                        <span className="absolute bottom-2 right-2 rounded bg-black/85 px-1.5 py-0.5 font-mono-tech text-[11px] font-bold text-white">
                          {item.durationText}
                        </span>
                      )}
                      {item.cachedSong?.status === 'ready' && (
                        <span className="absolute left-2 top-2 rounded bg-emerald-500/95 px-2 py-0.5 font-mono-tech text-[10px] font-bold text-slate-950">
                          มีในคลังแล้ว!
                        </span>
                      )}
                    </div>
                    <div className="flex-1 p-3 pb-1.5">
                      <p className="line-clamp-2 text-xs font-bold leading-snug text-white group-hover:text-[#ff8c52]">
                        {item.rawTitle}
                      </p>
                      <p className="mt-1 truncate text-[11px] text-slate-400">
                        {item.channel}
                        {item.viewsText ? ` • ${item.viewsText}` : ''}
                      </p>
                    </div>
                  </button>
                  <div className="px-3 pb-3 pt-1">
                    <button
                      type="button"
                      disabled={submitting || Boolean(activeMyJumpSong)}
                      title={
                        activeMyJumpSong
                          ? `ใช้สิทธิ์ลัดคิวไปแล้ว รอ "${activeMyJumpSong.song.title}" เล่นจบก่อน`
                          : 'ลัดคิวขึ้นเป็นเพลงถัดไป (จำกัด 1 คน / 1 คิว)'
                      }
                      onClick={() =>
                        void submitSongPayload({
                          sourceUrl: item.sourceUrl,
                          songTitle: item.title,
                          songArtist: item.artist,
                          durationSec: item.durationSec,
                          songMode: item.isKaraokeDirect ? 'karaoke_direct' : 'stem_ai',
                          jumpQueue: true,
                        })
                      }
                      className="inline-flex w-full items-center justify-center gap-1 rounded-xl border border-amber-400/35 bg-amber-500/18 py-2 text-xs font-bold text-amber-200 hover:bg-amber-500 hover:text-slate-950 disabled:opacity-35"
                    >
                      <CornerDownRight className="h-3.5 w-3.5" />
                      {activeMyJumpSong ? 'รอลัดคิว (ใช้สิทธิ์แล้ว)' : 'ลัดคิว'}
                    </button>
                  </div>
                </article>
              ))}
            </div>

            {hasMore && (
              <button
                type="button"
                disabled={loadingMore}
                onClick={() => void runSearch(sourceInput, Math.min(24, resultLimit + 8), true)}
                className="flex w-full items-center justify-center gap-1.5 rounded-xl border border-white/15 bg-white/8 py-2.5 text-xs font-bold text-white hover:bg-white/15"
              >
                {loadingMore ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <ChevronDown className="h-4 w-4" />
                )}
                ดูคลิปเพิ่มเติม (More +8 คลิป)
              </button>
            )}
          </div>
        )}

        {selectedUrl && (
          <div className="flex gap-2">
            <button
              type="submit"
              disabled={submitting}
              className="flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-[#ff5a1f] py-2.5 text-sm font-bold text-white shadow hover:bg-[#ff6d38] disabled:opacity-40"
            >
              <Plus className="h-4 w-4" />
              {submitting ? 'กำลังส่งคิว...' : `เพิ่ม "${title || sourceInput}"`}
            </button>
            <button
              type="button"
              disabled={submitting || Boolean(activeMyJumpSong)}
              onClick={() =>
                void submitSongPayload({
                  sourceUrl: selectedUrl,
                  songTitle: title.trim() || undefined,
                  songArtist: artist.trim() || undefined,
                  durationSec: selectedDurationSec || undefined,
                  songMode: mode,
                  jumpQueue: true,
                })
              }
              className="inline-flex items-center gap-1 rounded-xl border border-amber-400/35 bg-amber-500/20 px-4 py-2.5 text-xs font-bold text-amber-200 hover:bg-amber-500 hover:text-slate-950 disabled:opacity-35"
            >
              <CornerDownRight className="h-4 w-4" />
              ลัดคิว
            </button>
          </div>
        )}

        {feedback && <p className="text-xs text-emerald-300">{feedback}</p>}
        {error && <p className="text-xs text-rose-400">{error}</p>}
      </form>

      {/* Live Queue View */}
      <section className="rounded-2xl border border-white/10 bg-[#131722] p-4">
        <div className="mb-3 flex items-center justify-between">
          <h2 className="inline-flex items-center gap-2 font-display text-sm font-bold text-white">
            <ListMusic className="h-4 w-4 text-[#ff7a2f]" />
            คิวเพลงปัจจุบัน ({queued.length})
          </h2>
          <span className="font-mono-tech text-[10px] text-slate-400">Edge Sync 2s</span>
        </div>

        {playing && (
          <div className="mb-3 rounded-xl border border-[#ff5a1f]/40 bg-[#ff5a1f]/10 p-3">
            <p className="font-mono-tech text-[10px] font-bold text-[#ff8c3a]">กำลังเล่นอยู่</p>
            <p className="truncate text-sm font-bold text-white">{playing.song.title}</p>
            <p className="text-xs text-slate-300">ขอโดย {playing.requestedBy}</p>
          </div>
        )}

        <div className="space-y-2">
          {queued.length === 0 ? (
            <p className="py-6 text-center text-xs text-slate-400">
              ยังไม่มีเพลงรอคิว — ค้นหาแล้วกดเพิ่มเพลงแรกได้เลย!
            </p>
          ) : (
            queued.map((item, idx) => (
              <div
                key={item.id}
                className="flex items-center justify-between gap-2 rounded-xl border border-white/10 bg-[#181e2d] px-3 py-2.5"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <p className="truncate text-sm font-semibold text-white">
                      <span className="mr-1.5 font-mono-tech text-xs text-slate-400">#{idx + 1}</span>
                      {item.song.title}
                    </p>
                    {item.isPriorityJump && (
                      <span className="shrink-0 rounded bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-bold text-amber-300">
                        ลัดคิว
                      </span>
                    )}
                  </div>
                  <p className="text-[11px] text-slate-400">
                    ขอโดย {item.requestedBy} •{' '}
                    {item.mode === 'karaoke_direct' ? 'Direct' : item.song.status}
                  </p>
                </div>

                <div className="flex shrink-0 items-center gap-1">
                  {idx > 0 && !item.isPriorityJump && (
                    <button
                      type="button"
                      disabled={Boolean(activeMyJumpSong)}
                      onClick={() => void handleGuestMutate('play_next', item.id)}
                      className="inline-flex items-center gap-1 rounded-lg border border-amber-400/30 bg-amber-500/15 px-2 py-1 text-[11px] font-bold text-amber-200 hover:bg-amber-500 hover:text-slate-950 disabled:opacity-35"
                    >
                      <CornerDownRight className="h-3 w-3" />
                      ลัดคิว
                    </button>
                  )}
                  {room?.settings.allowGuestReorder && (
                    <button
                      type="button"
                      onClick={() => void handleGuestMutate('remove', item.id)}
                      className="rounded-lg bg-rose-500/15 p-1.5 text-rose-300"
                      aria-label="ลบจากคิว"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  )}
                </div>
              </div>
            ))
          )}
        </div>
      </section>
    </main>
  );
}
