import { NextRequest, NextResponse } from 'next/server';
import { verifyHostToken } from '@/lib/data/room-store';
import { createWorkerUploadTicket, resolveHomePcWorker } from '@/lib/worker-registry';

export async function GET(req: NextRequest) {
  const worker = await resolveHomePcWorker('voice');
  if (!worker.online || !worker.url) {
    return NextResponse.json(
      { error: 'AI แยกเสียง & RVC บนคอมที่บ้านปิดอยู่ (OFFLINE) — เปิดแอป BandBox AI Studio บนคอมเพื่อรวมไฟล์เพลงเต็ม' },
      { status: 503 }
    );
  }

  const sp = req.nextUrl.searchParams;
  const roomCode = (sp.get('roomCode') || '').trim().toUpperCase();
  const canonicalKey = (sp.get('canonicalKey') || '').trim();
  const format = (sp.get('format') || 'flac').trim().toLowerCase();
  const voiceId = (sp.get('voiceId') || '').trim().toLowerCase();
  const outFormat = sp.get('outFormat') === 'flac' ? 'flac' : 'mp3';
  const rawTitle = (sp.get('title') || canonicalKey).trim();
  const hostToken = req.headers.get('x-host-token') || sp.get('hostToken') || '';

  if (process.env.NEXT_PUBLIC_SUPABASE_URL) {
    const valid = roomCode ? await verifyHostToken(roomCode, hostToken) : false;
    if (!valid) {
      return NextResponse.json({ error: 'Host authorization required' }, { status: 403 });
    }
  }

  // On Vercel via Cloudflare Tunnel, redirect directly to the signed HTTPS worker download URL
  // so large 30-50 MB FLAC/MP3 files download at full speed without serverless payload limits.
  if (worker.publicUrl && !worker.url.startsWith('http://127.0.0.1') && !worker.url.startsWith('http://localhost')) {
    const ticket = createWorkerUploadTicket(300);
    const directUrl = `${worker.publicUrl}/voices/export-full/${encodeURIComponent(canonicalKey)}/${encodeURIComponent(format)}/${encodeURIComponent(voiceId)}?out_format=${outFormat}${ticket ? `&ticket=${encodeURIComponent(ticket)}` : ''}`;
    return NextResponse.redirect(directUrl, 302);
  }

  try {
    const headers: Record<string, string> = {};
    if (process.env.WORKER_AUTH_TOKEN) {
      headers.Authorization = `Bearer ${process.env.WORKER_AUTH_TOKEN}`;
    }
    const url = `${worker.url}/voices/export-full/${encodeURIComponent(canonicalKey)}/${encodeURIComponent(format)}/${encodeURIComponent(voiceId)}?out_format=${outFormat}`;
    const workerRes = await fetch(url, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(120000),
    });

    if (!workerRes.ok || !workerRes.body) {
      const err = (await workerRes.json().catch(() => ({}))) as { detail?: string };
      return NextResponse.json(
        { error: err.detail || 'ไม่สามารถสร้างไฟล์เพลงเต็มได้' },
        { status: workerRes.status }
      );
    }

    const safeBase = rawTitle.replace(/[\\/:*?"<>|]/g, '_').slice(0, 70) || canonicalKey;
    const downloadName = `${safeBase}_AI_Cover.${outFormat}`;
    const resHeaders = new Headers();
    resHeaders.set('Content-Type', outFormat === 'flac' ? 'audio/flac' : 'audio/mpeg');
    resHeaders.set(
      'Content-Disposition',
      `attachment; filename="ai_cover.${outFormat}"; filename*=UTF-8''${encodeURIComponent(downloadName)}`
    );
    const len = workerRes.headers.get('content-length');
    if (len) resHeaders.set('Content-Length', len);
    return new NextResponse(workerRes.body, { status: 200, headers: resHeaders });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Export failed' },
      { status: 502 }
    );
  }
}
