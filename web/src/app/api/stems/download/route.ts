import { NextRequest, NextResponse } from 'next/server';
import { verifyHostToken } from '@/lib/data/room-store';
import { AUDIO_FORMAT_META, STEM_NAMES, type AudioFormat, type StemName } from '@/lib/types';
import { resolveHomePcWorker } from '@/lib/worker-registry';

const SAFE_KEY_RE = /^[a-zA-Z0-9._-]{1,100}$/;
const SAFE_VOICE_RE = /^[a-z0-9_-]{2,48}$/;
const VALID_FORMATS = new Set<AudioFormat>(['flac', 'opus', 'wav']);
const VALID_STEMS = new Set<StemName>(STEM_NAMES);

let cachedGasToken: { token: string; expiresAt: number } | null = null;

async function getServerDriveAccessToken(): Promise<string | null> {
  if (cachedGasToken && Date.now() < cachedGasToken.expiresAt) {
    return cachedGasToken.token;
  }
  const gasUrl = process.env.GAS_WEBAPP_URL;
  const gasSecret = process.env.GAS_SHARED_SECRET;
  if (!gasUrl || !gasSecret) return null;

  const res = await fetch(gasUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ secret: gasSecret, action: 'getHostToken' }),
    redirect: 'follow',
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) return null;

  const data = (await res.json()) as {
    ok?: boolean;
    accessToken?: string;
    expiresInSec?: number;
  };
  if (!data.ok || !data.accessToken) return null;

  const ttlSec = Math.max(60, Math.min(2400, (data.expiresInSec ?? 3000) - 300));
  cachedGasToken = {
    token: data.accessToken,
    expiresAt: Date.now() + ttlSec * 1000,
  };
  return data.accessToken;
}

export async function GET(req: NextRequest) {
  const sp = req.nextUrl.searchParams;
  const roomCode = (sp.get('roomCode') || '').trim().toUpperCase();
  const canonicalKey = (sp.get('canonicalKey') || '').trim();
  const format = (sp.get('format') || 'flac').trim().toLowerCase() as AudioFormat;
  const stem = (sp.get('stem') || '').trim().toLowerCase() as StemName;
  const voiceId = (sp.get('voiceId') || '').trim().toLowerCase();
  const fileId = (sp.get('fileId') || '').trim();
  const hostToken = req.headers.get('x-host-token') || sp.get('hostToken') || '';

  if (process.env.NEXT_PUBLIC_SUPABASE_URL) {
    const valid = roomCode ? await verifyHostToken(roomCode, hostToken) : false;
    if (!valid) {
      return NextResponse.json({ error: 'Host authorization required' }, { status: 403 });
    }
  }

  if (!SAFE_KEY_RE.test(canonicalKey) || canonicalKey.includes('..')) {
    return NextResponse.json({ error: 'Invalid canonicalKey' }, { status: 400 });
  }
  if (!VALID_FORMATS.has(format)) {
    return NextResponse.json({ error: 'Invalid format' }, { status: 400 });
  }
  if (!VALID_STEMS.has(stem)) {
    return NextResponse.json({ error: 'Invalid stem' }, { status: 400 });
  }
  if (voiceId && !SAFE_VOICE_RE.test(voiceId)) {
    return NextResponse.json({ error: 'Invalid voiceId' }, { status: 400 });
  }

  const fallbackMime = AUDIO_FORMAT_META[format].mimeType;

  // Priority 1: Fast LAN / Home PC local disk stem cache (or live Tunnel when online)
  const worker = await resolveHomePcWorker();
  if (worker.online && worker.url) {
    try {
      const headers: Record<string, string> = {};
      if (process.env.WORKER_AUTH_TOKEN) {
        headers.Authorization = `Bearer ${process.env.WORKER_AUTH_TOKEN}`;
      }
      const workerEndpoint = voiceId
        ? `${worker.url}/stems/${encodeURIComponent(canonicalKey)}/${encodeURIComponent(format)}/voice/${encodeURIComponent(voiceId)}`
        : `${worker.url}/stems/${encodeURIComponent(canonicalKey)}/${encodeURIComponent(format)}/${encodeURIComponent(stem)}`;
      const workerRes = await fetch(workerEndpoint, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(10000),
      });
      if (workerRes.ok && workerRes.body) {
        const resHeaders = new Headers();
        resHeaders.set('Content-Type', workerRes.headers.get('content-type') || fallbackMime);
        const len = workerRes.headers.get('content-length');
        if (len) resHeaders.set('Content-Length', len);
        resHeaders.set('Cache-Control', 'private, max-age=3600');
        resHeaders.set('X-Stem-Source', 'home_pc');
        return new NextResponse(workerRes.body, { status: 200, headers: resHeaders });
      }
    } catch {
      // Home PC may be offline or does not have this track cached locally; fall through to Google Drive
    }
  }

  // Priority 2: Google Drive 5TB server-side streaming proxy (zero browser CORS issues!)
  if (fileId) {
    try {
      const token = await getServerDriveAccessToken();
      if (token) {
        const driveRes = await fetch(
          `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`,
          {
            method: 'GET',
            headers: { Authorization: `Bearer ${token}` },
            redirect: 'follow',
            signal: AbortSignal.timeout(60000),
          }
        );
        if (driveRes.ok && driveRes.body) {
          const resHeaders = new Headers();
          resHeaders.set('Content-Type', driveRes.headers.get('content-type') || fallbackMime);
          const len = driveRes.headers.get('content-length');
          if (len) resHeaders.set('Content-Length', len);
          resHeaders.set('Cache-Control', 'private, max-age=3600');
          resHeaders.set('X-Stem-Source', 'google_drive');
          return new NextResponse(driveRes.body, { status: 200, headers: resHeaders });
        }
      }
    } catch {
      // Fall through to 404 below
    }
  }

  return NextResponse.json(
    { error: 'ไม่พบไฟล์เสียงแยกแทร็กทั้งในเครื่องคอมบ้านและ Google Drive' },
    { status: 404 }
  );
}
