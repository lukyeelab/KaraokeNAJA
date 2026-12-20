'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { Link2, Search, Sparkles, X } from 'lucide-react';
import type { AudioFormat, QueueMode, SlimQueueSong } from '@/lib/types';

interface AddSongDialogProps {
  open: boolean;
  defaultAudioFormat: AudioFormat;
  defaultReplaceExisting: boolean;
  onClose: () => void;
  onSubmitSong: (payload: {
    sourceInput: string;
    title?: string;
    artist?: string;
    requestedBy?: string;
    modeOverride: QueueMode;
    audioFormatOverride: AudioFormat;
    replaceExisting: boolean;
    playNext: boolean;
  }) => Promise<void>;
}

interface ProbeResponse {
  youtubeProbe: {
    youtubeId: string;
    sourceUrl: string;
    title: string;
    artist: string;
    rawTitle: string;
    thumbnailUrl: string;
    isKaraokeDirect: boolean;
  } | null;
  cached: SlimQueueSong[];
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

  const [input, setInput] = useState('');
  const [title, setTitle] = useState('');
  const [artist, setArtist] = useState('');
  const [requestedBy, setRequestedBy] = useState('Host');
  const [mode, setMode] = useState<QueueMode>('stem_ai');
  const [audioFormat, setAudioFormat] = useState<AudioFormat>(defaultAudioFormat);
  const [replaceExisting, setReplaceExisting] = useState(defaultReplaceExisting);
  const [playNext, setPlayNext] = useState(false);
  const [probing, setProbing] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [probeInfo, setProbeInfo] = useState<ProbeResponse['youtubeProbe']>(null);
  const [cachedResults, setCachedResults] = useState<SlimQueueSong[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setAudioFormat(defaultAudioFormat);
    setReplaceExisting(defaultReplaceExisting);
  }, [defaultAudioFormat, defaultReplaceExisting]);

  // Native <dialog> open/close + Safari closedBy light-dismiss fallback
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    if (open && !dialog.open) {
      dialog.showModal();
    } else if (!open && dialog.open) {
      dialog.close();
    }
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

  const handleProbe = async () => {
    if (!input.trim()) return;
    setProbing(true);
    setError(null);
    try {
      const res = await fetch(`/api/search?q=${encodeURIComponent(input.trim())}`);
      const data = (await res.json()) as ProbeResponse;
      setCachedResults(data.cached || []);
      setProbeInfo(data.youtubeProbe);
      if (data.youtubeProbe) {
        setTitle(data.youtubeProbe.title);
        setArtist(data.youtubeProbe.artist);
        setMode(data.youtubeProbe.isKaraokeDirect ? 'karaoke_direct' : 'stem_ai');
      }
    } catch {
      setError('ตรวจสอบลิงก์ไม่สำเร็จ');
    } finally {
      setProbing(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!input.trim() && !title.trim()) {
      setError('กรุณาใส่ลิงก์ YouTube หรือชื่อเพลง');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await onSubmitSong({
        sourceInput: input.trim() || title.trim(),
        title: title.trim() || undefined,
        artist: artist.trim() || undefined,
        requestedBy: requestedBy.trim() || 'Host',
        modeOverride: mode,
        audioFormatOverride: audioFormat,
        replaceExisting,
        playNext,
      });
      setInput('');
      setTitle('');
      setArtist('');
      setProbeInfo(null);
      setPlayNext(false);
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
      className="studio-dialog"
    >
      <div className="flex items-center justify-between border-b border-white/10 px-5 py-4">
        <h1 id={titleId} className="font-display text-lg font-bold text-white">
          เพิ่มเพลงเข้าคิวคาราโอเกะ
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

      <form onSubmit={handleSubmit} className="space-y-4 p-5">
        <div>
          <label htmlFor="add-song-source" className="mb-1.5 block text-xs font-semibold text-slate-300">
            ลิงก์ YouTube หรือค้นหาชื่อเพลงในคลัง
          </label>
          <div className="flex gap-2">
            <div className="relative flex-1">
              <Link2 className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
              <input
                id="add-song-source"
                type="text"
                autoFocus
                value={input}
                onChange={(e) => setInput(e.target.value)}
                placeholder="วางลิงก์ https://youtu.be/... หรือพิมพ์ชื่อเพลง - ศิลปิน"
                className="w-full rounded-xl border border-white/15 bg-black/40 py-2.5 pl-9 pr-3 text-sm text-white placeholder:text-slate-500 focus:border-[#ff5a1f] focus:outline-none"
              />
            </div>
            <button
              type="button"
              onClick={handleProbe}
              disabled={probing}
              className="inline-flex items-center gap-1.5 rounded-xl border border-white/15 bg-white/10 px-3.5 py-2 text-xs font-semibold text-white hover:bg-white/15"
            >
              <Search className="h-4 w-4" />
              {probing ? 'กำลังเช็ก...' : 'ตรวจสอบ'}
            </button>
          </div>
        </div>

        {/* Auto-detected YouTube info */}
        {probeInfo && (
          <div className="flex items-center gap-3 rounded-xl border border-cyan-400/30 bg-cyan-500/10 p-3">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={probeInfo.thumbnailUrl}
              alt={probeInfo.title}
              className="h-14 w-24 rounded-lg object-cover"
            />
            <div className="min-w-0 flex-1 text-xs">
              <p className="truncate font-bold text-white">{probeInfo.rawTitle}</p>
              <p className="mt-1 text-cyan-200">
                {probeInfo.isKaraokeDirect
                  ? 'ตรวจพบว่าเป็นคลิปคาราโอเกะอยู่แล้ว → แนะนำโหมด Direct (ข้าม AI)'
                  : 'ตรวจพบว่าเป็น MV/เพลงปกติ → แนะนำโหมด Stem AI 4 แทร็ก + ซ้อนเนื้อเพลง'}
              </p>
            </div>
          </div>
        )}

        {/* Quick pick from cached songs */}
        {cachedResults.length > 0 && (
          <div className="space-y-1.5">
            <p className="text-[11px] font-semibold text-slate-400">เพลงที่มีในคลังแคชแล้ว:</p>
            <div className="max-h-28 space-y-1 overflow-y-auto">
              {cachedResults.map((s) => (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => {
                    setInput(s.youtubeId ? `https://www.youtube.com/watch?v=${s.youtubeId}` : s.title);
                    setTitle(s.title);
                    setArtist(s.artist);
                    setMode(s.isKaraokeDirect ? 'karaoke_direct' : 'stem_ai');
                  }}
                  className="flex w-full items-center justify-between rounded-lg border border-white/10 bg-white/5 px-3 py-1.5 text-left text-xs hover:bg-white/10"
                >
                  <span className="truncate font-medium text-white">
                    {s.title} {s.artist ? `— ${s.artist}` : ''}
                  </span>
                  <span className="font-mono-tech text-[10px] text-emerald-300">
                    {s.audioFormat.toUpperCase()} • {s.status}
                  </span>
                </button>
              ))}
            </div>
          </div>
        )}

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label htmlFor="add-song-title" className="mb-1 block text-xs text-slate-400">
              ชื่อเพลง (ใช้ค้นหาเนื้อเพลง)
            </label>
            <input
              id="add-song-title"
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="เช่น ทรงอย่างแบด"
              className="w-full rounded-xl border border-white/15 bg-black/40 px-3 py-2 text-sm text-white focus:border-[#ff5a1f] focus:outline-none"
            />
          </div>
          <div>
            <label htmlFor="add-song-artist" className="mb-1 block text-xs text-slate-400">
              ชื่อศิลปิน
            </label>
            <input
              id="add-song-artist"
              type="text"
              value={artist}
              onChange={(e) => setArtist(e.target.value)}
              placeholder="เช่น Paper Planes"
              className="w-full rounded-xl border border-white/15 bg-black/40 px-3 py-2 text-sm text-white focus:border-[#ff5a1f] focus:outline-none"
            />
          </div>
        </div>

        {/* Mode & Format */}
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

        <div className="flex justify-end gap-2 pt-2">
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
