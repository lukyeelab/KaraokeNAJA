'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import {
  Disc3,
  HardDrive,
  Mic2,
  QrCode,
  Radio,
  Sliders,
  Sparkles,
  Users,
} from 'lucide-react';

export default function HomePage() {
  const router = useRouter();
  const [roomName, setRoomName] = useState('BandBox Karaoke Stage');
  const [joinCode, setJoinCode] = useState('');
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleCreateHostRoom = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreating(true);
    setError(null);
    try {
      const res = await fetch('/api/rooms', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: roomName }),
      });
      const data = (await res.json()) as {
        room?: { code: string };
        hostToken?: string;
        error?: string;
      };
      if (!res.ok || !data.room?.code || !data.hostToken) {
        throw new Error(data.error || 'สร้างห้องไม่สำเร็จ');
      }
      localStorage.setItem(`bandbox_host_token_${data.room.code}`, data.hostToken);
      router.push(`/host/${data.room.code}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'เกิดข้อผิดพลาด');
    } finally {
      setCreating(false);
    }
  };

  const handleJoinGuest = (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = joinCode.trim().toUpperCase();
    if (!cleaned) return;
    router.push(`/join/${cleaned}`);
  };

  return (
    <main className="mx-auto flex min-h-screen max-w-6xl flex-col justify-center px-4 py-10 sm:px-6 lg:px-8">
      {/* Studio Brand Header */}
      <div className="mb-10 text-center">
        <div className="mb-4 inline-flex items-center gap-2 rounded-full border border-[#ff5a1f]/40 bg-[#ff5a1f]/15 px-4 py-1.5 text-xs font-semibold text-[#ff8c3a]">
          <Radio className="h-3.5 w-3.5" />
          JBL BandBox Trio-Inspired • FLAC Default • 5TB Drive + 3-Tier AI
        </div>
        <h1 className="font-display text-4xl font-bold tracking-tight text-white sm:text-5xl">
          BandBox <span className="text-[#ff5a1f]">Web Karaoke</span>
        </h1>
        <p className="mx-auto mt-3 max-w-2xl text-sm text-slate-300 sm:text-base">
          แยกเสียงร้อง กีตาร์ กลอง และ Others อิสระ 0–100% พร้อมปรับคีย์ Pitch ±6, ซ้อนเนื้อเพลงคาราโอเกะทับ MV,
          และระบบคิว QR รองรับเพื่อน 50–100+ คน
        </p>
      </div>

      {/* Host vs Guest Entry Cards */}
      <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
        {/* Host Tablet Console */}
        <form
          onSubmit={handleCreateHostRoom}
          className="flex flex-col justify-between rounded-3xl border border-[#ff5a1f]/35 bg-[#131722]/95 p-6 shadow-2xl"
        >
          <div>
            <div className="mb-4 flex h-12 w-12 items-center justify-center rounded-2xl bg-[#ff5a1f]/20 text-[#ff7a2f] ring-1 ring-[#ff5a1f]/40">
              <Sliders className="h-6 w-6" />
            </div>
            <h2 className="font-display text-2xl font-bold text-white">เปิดเครื่อง Host (Tablet / PC)</h2>
            <p className="mt-1.5 text-sm text-slate-400">
              หน้าจอหลักสำหรับเปิด MV, มิกซ์ 4 แทร็ก, แคชเพลงลง IndexedDB และโชว์ QR ให้เพื่อนสแกนขอเพลง
            </p>

            <div className="mt-5">
              <label htmlFor="room-name-input" className="mb-1.5 block text-xs font-semibold text-slate-300">
                ชื่อห้องคาราโอเกะ
              </label>
              <input
                id="room-name-input"
                type="text"
                value={roomName}
                onChange={(e) => setRoomName(e.target.value)}
                className="w-full rounded-xl border border-white/15 bg-black/40 px-3.5 py-2.5 text-sm text-white focus:border-[#ff5a1f] focus:outline-none"
              />
            </div>
          </div>

          <div className="mt-6 space-y-2">
            {error && <p className="text-xs text-rose-400">{error}</p>}
            <button
              type="submit"
              disabled={creating}
              className="flex w-full items-center justify-center gap-2 rounded-xl bg-[#ff5a1f] px-5 py-3 text-sm font-bold text-white shadow-lg shadow-[#ff5a1f]/25 transition hover:bg-[#ff6d38] disabled:opacity-50"
            >
              <Sparkles className="h-4 w-4" />
              {creating ? 'กำลังสร้างเวที...' : 'เปิดเวทีคาราโอเกะ Host ทันที'}
            </button>
          </div>
        </form>

        {/* Guest Phone QR Join */}
        <form
          onSubmit={handleJoinGuest}
          className="flex flex-col justify-between rounded-3xl border border-white/10 bg-[#131722]/90 p-6 shadow-2xl"
        >
          <div>
            <div className="mb-4 flex h-12 w-12 items-center justify-center rounded-2xl bg-cyan-500/15 text-cyan-300 ring-1 ring-cyan-400/35">
              <QrCode className="h-6 w-6" />
            </div>
            <h2 className="font-display text-2xl font-bold text-white">เข้าร่วมคิวเพลง (มือถือ Guest)</h2>
            <p className="mt-1.5 text-sm text-slate-400">
              หน้าเว็บเบาพิเศษสำหรับเพื่อนสแกน QR ดูคิวสดและขอเพลง — ไม่โหลดไฟล์เสียงหนัก ไม่เปลืองแบต
            </p>

            <div className="mt-5">
              <label htmlFor="join-code-input" className="mb-1.5 block text-xs font-semibold text-slate-300">
                กรอกรหัสห้อง 6 หลัก (หรือสแกน QR จากจอ Host)
              </label>
              <input
                id="join-code-input"
                type="text"
                value={joinCode}
                onChange={(e) => setJoinCode(e.target.value.toUpperCase())}
                placeholder="เช่น DEMO01"
                maxLength={8}
                className="w-full rounded-xl border border-white/15 bg-black/40 px-3.5 py-2.5 font-mono-tech text-base uppercase tracking-widest text-white placeholder:tracking-normal placeholder:text-slate-500 focus:border-cyan-400 focus:outline-none"
              />
            </div>
          </div>

          <button
            type="submit"
            disabled={!joinCode.trim()}
            className="mt-6 flex w-full items-center justify-center gap-2 rounded-xl border border-cyan-400/40 bg-cyan-500/20 px-5 py-3 text-sm font-bold text-cyan-100 transition hover:bg-cyan-500/30 disabled:opacity-40"
          >
            <Users className="h-4 w-4" />
            เข้าห้องเพื่อกดคิวเพลง
          </button>
        </form>
      </div>

      {/* Feature Architecture Summary */}
      <div className="mt-8 grid grid-cols-1 gap-3 sm:grid-cols-3">
        <div className="rounded-2xl border border-white/10 bg-white/5 p-4">
          <div className="mb-1.5 inline-flex items-center gap-2 text-xs font-bold text-[#ff8c3a]">
            <Mic2 className="h-4 w-4" />
            4-Stem AI + Pitch ±6
          </div>
          <p className="text-xs text-slate-400">
            แยก Vocals, Guitar, Drums, Others (0–100%) ปรับคีย์และจังหวะสดๆ ด้วย Signalsmith Stretch
          </p>
        </div>
        <div className="rounded-2xl border border-white/10 bg-white/5 p-4">
          <div className="mb-1.5 inline-flex items-center gap-2 text-xs font-bold text-cyan-300">
            <HardDrive className="h-4 w-4" />
            Google Drive 5TB + IndexedDB
          </div>
          <p className="text-xs text-slate-400">
            เก็บไฟล์ FLAC Lossless 100% บน Drive ผ่าน Code.gs Chunk 8 MiB และแคชลง Tablet ไว้ร้องซ้ำ
          </p>
        </div>
        <div className="rounded-2xl border border-white/10 bg-white/5 p-4">
          <div className="mb-1.5 inline-flex items-center gap-2 text-xs font-bold text-emerald-300">
            <Disc3 className="h-4 w-4" />
            2-Lane Queue + 3-Tier GPU
          </div>
          <p className="text-xs text-slate-400">
            Lane 1 ด่วน (Tablet → คอม 6GB → Modal GPU), Lane 2 เพลงที่ถูกลบแอบแยกเฉพาะคอมบ้านตอนว่าง
          </p>
        </div>
      </div>
    </main>
  );
}
