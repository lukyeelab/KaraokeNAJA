'use client';

import { memo, useEffect, useId, useRef, useState } from 'react';
import QRCode from 'qrcode';
import { Check, Copy, QrCode, Users, X } from 'lucide-react';

interface QrShareDialogProps {
  open: boolean;
  roomCode: string;
  allowGuestReorder: boolean;
  onToggleGuestReorder: (allowed: boolean) => void;
  onClose: () => void;
}

export const QrShareDialog = memo(function QrShareDialog({
  open,
  roomCode,
  allowGuestReorder,
  onToggleGuestReorder,
  onClose,
}: QrShareDialogProps) {
  const titleId = useId();
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const [svgMarkup, setSvgMarkup] = useState('');
  const [joinUrl, setJoinUrl] = useState('');
  const [copied, setCopied] = useState(false);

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
      onCloseRef.current();
    };
    dialog.addEventListener('close', handleClose);
    return () => dialog.removeEventListener('close', handleClose);
  }, []);

  useEffect(() => {
    if (!open || typeof window === 'undefined') return;
    const url = `${window.location.origin}/join/${roomCode}`;
    setJoinUrl(url);
    QRCode.toString(url, {
      type: 'svg',
      margin: 2,
      color: { dark: '#0b0d12', light: '#ffffff' },
    })
      .then(setSvgMarkup)
      .catch(() => setSvgMarkup(''));
  }, [open, roomCode]);

  const copyLink = async () => {
    if (!joinUrl) return;
    await navigator.clipboard.writeText(joinUrl).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      {...({ closedby: 'any' } as Record<string, string>)}
      className="studio-dialog"
    >
      <div className="flex items-center justify-between border-b border-white/10 px-5 py-4">
        <h1 id={titleId} className="inline-flex items-center gap-2 font-display text-lg font-bold text-white">
          <QrCode className="h-5 w-5 text-[#ff7a2f]" />
          ชวนเพื่อนสแกน QR เข้าคิว (รองรับ 50–100+ คน)
        </h1>
        <button
          type="button"
          onClick={() => dialogRef.current?.close()}
          className="rounded-lg p-1.5 text-slate-400 hover:bg-white/10 hover:text-white"
          aria-label="ปิด"
        >
          <X className="h-5 w-5" />
        </button>
      </div>

      <div className="space-y-4 p-5 text-center">
        <div className="mx-auto flex h-56 w-56 items-center justify-center overflow-hidden rounded-2xl bg-white p-3 shadow-xl">
          {svgMarkup ? (
            <div
              className="h-full w-full [&>svg]:h-full [&>svg]:w-full"
              dangerouslySetInnerHTML={{ __html: svgMarkup }}
            />
          ) : (
            <span className="text-xs text-slate-500">กำลังสร้าง QR...</span>
          )}
        </div>

        <div>
          <p className="text-xs text-slate-400">รหัสห้อง (Room Code)</p>
          <p className="font-mono-tech text-3xl font-bold tracking-[0.25em] text-[#ff8c3a]">
            {roomCode}
          </p>
        </div>

        <div className="flex items-center gap-2 rounded-xl border border-white/10 bg-black/40 p-2 text-left">
          <span className="flex-1 truncate px-2 font-mono-tech text-xs text-slate-300">
            {joinUrl}
          </span>
          <button
            type="button"
            onClick={copyLink}
            className="inline-flex items-center gap-1 rounded-lg bg-white/10 px-3 py-1.5 text-xs font-semibold text-white hover:bg-white/20"
          >
            {copied ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
            {copied ? 'คัดลอกแล้ว' : 'คัดลอกลิงก์'}
          </button>
        </div>

        <div className="rounded-xl border border-white/10 bg-white/5 p-3.5 text-left text-xs">
          <label className="flex cursor-pointer items-center justify-between gap-3">
            <span className="flex items-center gap-2 text-slate-200">
              <Users className="h-4 w-4 shrink-0 text-cyan-300" />
              <span>
                อนุญาตให้เพื่อนใช้สิทธิ์ <strong>&ldquo;ลัดคิว&rdquo;</strong> (1 ครั้งต่อเพลง)
              </span>
            </span>
            <input
              type="checkbox"
              checked={allowGuestReorder}
              onChange={(e) => onToggleGuestReorder(e.target.checked)}
              className="h-5 w-5 shrink-0 accent-[#ff5a1f]"
            />
          </label>
          <p className="mt-1.5 text-[11px] text-slate-400">
            ควบคุมว่าแขกในห้องสามารถกดปุ่มลัดคิว 1 ครั้ง (Priority Jump) หรือเลื่อนลำดับเพลงของตัวเองได้หรือไม่ • หน้า Guest ใช้ Vercel Edge Cache (2s) รองรับ 50–100+ คนได้โดยไม่เปลือง Supabase Egress
          </p>
        </div>
      </div>
    </dialog>
  );
});
