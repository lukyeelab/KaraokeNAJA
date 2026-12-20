'use client';

import { useCallback, useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import {
  ChevronUpCircle,
  Link2,
  ListMusic,
  Plus,
  Radio,
  Search,
  Trash2,
} from 'lucide-react';
import type { QueueItem, QueueMode, RoomRecord, SlimQueueSong } from '@/lib/types';

interface GuestQueuePayload {
  room: RoomRecord;
  playing: QueueItem | null;
  queued: QueueItem[];
  wishlistCount: number;
}

export default function GuestJoinPage() {
  const params = useParams<{ roomCode: string }>();
  const roomCode = (params.roomCode || '').toUpperCase();

  const [room, setRoom] = useState<RoomRecord | null>(null);
  const [playing, setPlaying] = useState<QueueItem | null>(null);
  const [queued, setQueued] = useState<QueueItem[]>([]);
  const [nickname, setNickname] = useState('เพื่อน');
  const [sourceInput, setSourceInput] = useState('');
  const [title, setTitle] = useState('');
  const [artist, setArtist] = useState('');
  const [mode, setMode] = useState<QueueMode>('stem_ai');
  const [playNext, setPlayNext] = useState(false);
  const [cachedMatches, setCachedMatches] = useState<SlimQueueSong[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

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

  const handleSearchProbe = async () => {
    if (!sourceInput.trim()) return;
    try {
      const res = await fetch(`/api/search?q=${encodeURIComponent(sourceInput.trim())}`);
      if (!res.ok) return;
      const data = (await res.json()) as {
        youtubeProbe: {
          title: string;
          artist: string;
          isKaraokeDirect: boolean;
        } | null;
        cached: SlimQueueSong[];
      };
      setCachedMatches(data.cached || []);
      if (data.youtubeProbe) {
        setTitle(data.youtubeProbe.title);
        setArtist(data.youtubeProbe.artist);
        setMode(data.youtubeProbe.isKaraokeDirect ? 'karaoke_direct' : 'stem_ai');
        setFeedback(
          data.youtubeProbe.isKaraokeDirect
            ? 'พบคลิปคาราโอเกะสำเร็จรูป (โหมด Direct)'
            : 'พบคลิป MV ปกติ (โหมด Stem AI 4 แทร็ก)'
        );
      }
    } catch {
      // ignore
    }
  };

  const handleAddSong = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!sourceInput.trim()) return;
    setSubmitting(true);
    setFeedback(null);
    setError(null);
    try {
      const res = await fetch(`/api/rooms/${encodeURIComponent(roomCode)}/queue`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sourceInput: sourceInput.trim(),
          title: title.trim() || undefined,
          artist: artist.trim() || undefined,
          requestedBy: nickname.trim() || 'Guest',
          modeOverride: mode,
          playNext,
        }),
      });
      const data = (await res.json()) as { deduplicatedCacheHit?: boolean; error?: string };
      if (!res.ok) throw new Error(data.error || 'เพิ่มเพลงไม่สำเร็จ');

      setSourceInput('');
      setTitle('');
      setArtist('');
      setPlayNext(false);
      setFeedback(
        data.deduplicatedCacheHit
          ? 'เพิ่มเข้าคิวแล้ว! (มีไฟล์แคชพร้อมเล่นทันที)'
          : 'เพิ่มเข้าคิวแล้ว! ระบบกำลังเตรียมเพลงในพื้นหลัง'
      );
      await loadQueue();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'เพิ่มเพลงไม่สำเร็จ');
    } finally {
      setSubmitting(false);
    }
  };

  const handleGuestMutate = async (action: 'play_next' | 'remove', queueItemId: string) => {
    const res = await fetch(`/api/rooms/${encodeURIComponent(roomCode)}/queue`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, queueItemId }),
    });
    if (res.ok) {
      setFeedback(action === 'remove' ? 'ลบออกจากคิวแล้ว' : 'ลัดคิวเรียบร้อย');
      await loadQueue();
    }
  };

  return (
    <main className="mx-auto min-h-screen max-w-xl px-4 py-5">
      {/* Compact Header */}
      <header className="mb-4 flex items-center justify-between rounded-2xl border border-white/10 bg-[#131722] px-4 py-3">
        <div>
          <div className="flex items-center gap-2">
            <Radio className="h-4 w-4 text-[#ff5a1f]" />
            <h1 className="font-display text-base font-bold text-white">
              {room?.name || `ห้อง ${roomCode}`}
            </h1>
          </div>
          <p className="text-[11px] text-slate-400">โหมดมือถือ Guest (เบาพิเศษ ไม่โหลดเสียง)</p>
        </div>
        <span className="rounded-lg bg-[#ff5a1f]/20 px-2.5 py-1 font-mono-tech text-xs font-bold text-[#ff8c3a]">
          {roomCode}
        </span>
      </header>

      {/* Request Song Form */}
      <form
        onSubmit={handleAddSong}
        className="mb-5 space-y-3 rounded-2xl border border-white/10 bg-[#131722] p-4 shadow-xl"
      >
        <div className="grid grid-cols-3 gap-2">
          <div className="col-span-2">
            <label htmlFor="guest-source" className="mb-1 block text-xs text-slate-300">
              วางลิงก์ YouTube หรือค้นหาเพลง
            </label>
            <div className="relative">
              <Link2 className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
              <input
                id="guest-source"
                type="text"
                value={sourceInput}
                onChange={(e) => setSourceInput(e.target.value)}
                placeholder="https://youtu.be/... หรือชื่อเพลง"
                className="w-full rounded-xl border border-white/15 bg-black/40 py-2 pl-8 pr-2.5 text-sm text-white focus:border-[#ff5a1f] focus:outline-none"
              />
            </div>
          </div>
          <div>
            <label htmlFor="guest-nick" className="mb-1 block text-xs text-slate-300">
              ชื่อของคุณ
            </label>
            <input
              id="guest-nick"
              type="text"
              value={nickname}
              onChange={(e) => setNickname(e.target.value)}
              maxLength={24}
              className="w-full rounded-xl border border-white/15 bg-black/40 px-2.5 py-2 text-sm text-white"
            />
          </div>
        </div>

        <div className="flex gap-2">
          <button
            type="button"
            onClick={handleSearchProbe}
            className="inline-flex items-center gap-1 rounded-xl border border-white/15 bg-white/10 px-3 py-2 text-xs font-semibold text-white"
          >
            <Search className="h-3.5 w-3.5" />
            ดึงชื่อคลิป
          </button>

          <select
            aria-label="โหมดเพลง"
            value={mode}
            onChange={(e) => setMode(e.target.value as QueueMode)}
            className="flex-1 rounded-xl border border-white/15 bg-[#0f131d] px-2.5 py-2 text-xs text-white"
          >
            <option value="stem_ai">Stem AI 4 แทร็ก + เนื้อเพลง</option>
            <option value="karaoke_direct">คาราโอเกะสำเร็จรูป (Direct)</option>
          </select>
        </div>

        {(title || artist) && (
          <div className="grid grid-cols-2 gap-2">
            <input
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="ชื่อเพลง"
              className="rounded-xl border border-white/15 bg-black/40 px-2.5 py-1.5 text-xs text-white"
            />
            <input
              type="text"
              value={artist}
              onChange={(e) => setArtist(e.target.value)}
              placeholder="ศิลปิน"
              className="rounded-xl border border-white/15 bg-black/40 px-2.5 py-1.5 text-xs text-white"
            />
          </div>
        )}

        {cachedMatches.length > 0 && (
          <div className="space-y-1">
            <p className="text-[11px] text-emerald-300">เพลงที่มีแคชพร้อมร้องทันที:</p>
            {cachedMatches.slice(0, 4).map((s) => (
              <button
                key={s.id}
                type="button"
                onClick={() => {
                  setSourceInput(s.youtubeId ? `https://www.youtube.com/watch?v=${s.youtubeId}` : s.title);
                  setTitle(s.title);
                  setArtist(s.artist);
                }}
                className="flex w-full items-center justify-between rounded-lg bg-white/5 px-2.5 py-1.5 text-left text-xs text-slate-200 hover:bg-white/10"
              >
                <span className="truncate">{s.title}</span>
                <span className="font-mono-tech text-[10px] text-emerald-300">{s.status}</span>
              </button>
            ))}
          </div>
        )}

        {room?.settings.allowGuestReorder && (
          <label className="flex items-center gap-2 text-xs text-slate-300">
            <input
              type="checkbox"
              checked={playNext}
              onChange={(e) => setPlayNext(e.target.checked)}
              className="h-4 w-4 accent-[#ff5a1f]"
            />
            ลัดคิวขึ้นเป็นเพลงถัดไป (Play Next)
          </label>
        )}

        <button
          type="submit"
          disabled={submitting || !sourceInput.trim()}
          className="flex w-full items-center justify-center gap-1.5 rounded-xl bg-[#ff5a1f] py-2.5 text-sm font-bold text-white shadow hover:bg-[#ff6d38] disabled:opacity-40"
        >
          <Plus className="h-4 w-4" />
          {submitting ? 'กำลังส่งคิว...' : 'เพิ่มเพลงเข้าคิว'}
        </button>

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
              ยังไม่มีเพลงรอคิว — เพิ่มเพลงแรกได้เลย!
            </p>
          ) : (
            queued.map((item, idx) => (
              <div
                key={item.id}
                className="flex items-center justify-between gap-2 rounded-xl border border-white/10 bg-[#181e2d] px-3 py-2.5"
              >
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-semibold text-white">
                    <span className="mr-1.5 font-mono-tech text-xs text-slate-400">#{idx + 1}</span>
                    {item.song.title}
                  </p>
                  <p className="text-[11px] text-slate-400">
                    ขอโดย {item.requestedBy} •{' '}
                    {item.mode === 'karaoke_direct' ? 'Direct' : item.song.status}
                  </p>
                </div>

                {room?.settings.allowGuestReorder && (
                  <div className="flex items-center gap-1">
                    {idx > 0 && (
                      <button
                        type="button"
                        onClick={() => void handleGuestMutate('play_next', item.id)}
                        className="rounded-lg bg-cyan-500/15 p-1.5 text-cyan-200"
                        aria-label="ลัดคิว"
                      >
                        <ChevronUpCircle className="h-4 w-4" />
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => void handleGuestMutate('remove', item.id)}
                      className="rounded-lg bg-rose-500/15 p-1.5 text-rose-300"
                      aria-label="ลบจากคิว"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                )}
              </div>
            ))
          )}
        </div>
      </section>
    </main>
  );
}
