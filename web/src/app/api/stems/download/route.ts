import { NextRequest, NextResponse } from 'next/server';
import { verifyHostToken } from '@/lib/data/room-store';
import { getServerDriveAccessToken } from '@/lib/drive/server-drive';
import { AUDIO_FORMAT_META, STEM_NAMES, type AudioFormat, type StemName } from '@/lib/types';
import { resolveAllHomePcWorkers } from '@/lib/worker-registry';

const SAFE_KEY_RE = /^[a-zA-Z0-9._-]{1,100}$/;
const SAFE_VOICE_RE = /^[a-z0-9_-]{2,64}$/;
const VALID_FORMATS = new Set<AudioFormat>(['flac', 'opus', 'wav']);
const VALID_STEMS = new Set<StemName>(STEM_NAMES);

/**
 * Fetches with a timeout strictly on establishing connection + receiving headers.
 * Clears the timer the instant headers arrive so streaming large audio bodies never aborts mid-download.
 */
async function fetchWithHeaderTimeout(
  url: string,
  init: RequestInit,
  headerTimeoutMs: number
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), headerTimeoutMs);
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    clearTimeout(timer);
    return res;
  } catch (err) {
    clearTimeout(timer);
    throw err;
  }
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

  const tryGoogleDrive = async (): Promise<NextResponse | null> => {
    if (!fileId) return null;
    try {
      const token = await getServerDriveAccessToken();
      if (!token) return null;
      const driveRes = await fetchWithHeaderTimeout(
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`,
        {
          method: 'GET',
          headers: { Authorization: `Bearer ${token}` },
          redirect: 'follow',
        },
        20000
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
    } catch {
      // Fall through to Home PC fallback
    }
    return null;
  };

  const tryHomePcWorker = async (): Promise<NextResponse | null> => {
    const cluster = await resolveAllHomePcWorkers();
    const candidates = cluster.nodes
      .filter((n) => n.online && Boolean(n.url))
      .sort((a, b) => {
        if (voiceId) {
          const aRvc = a.rvcReady === true ? 2 : a.rvcReady === false ? 0 : 1;
          const bRvc = b.rvcReady === true ? 2 : b.rvcReady === false ? 0 : 1;
          if (aRvc !== bRvc) return bRvc - aRvc;
          const vramDiff = (b.vramGb ?? 0) - (a.vramGb ?? 0);
          if (Math.abs(vramDiff) >= 0.5) return vramDiff;
        }
        if (a.role !== b.role) return a.role === 'primary' ? -1 : 1;
        return (b.vramGb ?? 0) - (a.vramGb ?? 0);
      });

    if (candidates.length === 0) return null;

    const headers: Record<string, string> = {};
    if (process.env.WORKER_AUTH_TOKEN) {
      headers.Authorization = `Bearer ${process.env.WORKER_AUTH_TOKEN}`;
    }

    for (const node of candidates) {
      if (!node.url) continue;
      try {
        const workerEndpoint = voiceId
          ? `${node.url}/stems/${encodeURIComponent(canonicalKey)}/${encodeURIComponent(format)}/voice/${encodeURIComponent(voiceId)}`
          : `${node.url}/stems/${encodeURIComponent(canonicalKey)}/${encodeURIComponent(format)}/${encodeURIComponent(stem)}`;
        const workerRes = await fetchWithHeaderTimeout(
          workerEndpoint,
          {
            method: 'GET',
            headers,
          },
          5000
        );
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
        // Try next online Home PC node (e.g. RTX 3060 vs GTX 1060)
      }
    }
    return null;
  };

  // Drive-first when fileId is present (avoids wasted Cloudflare Tunnel 404 hops once local stems are purged);
  // Home PC first when fileId is empty (localOnly fallback or brand-new RVC cover still uploading to Drive).
  if (fileId) {
    const driveStream = await tryGoogleDrive();
    if (driveStream) return driveStream;
    const homeStream = await tryHomePcWorker();
    if (homeStream) return homeStream;
  } else {
    const homeStream = await tryHomePcWorker();
    if (homeStream) return homeStream;
  }

  return NextResponse.json(
    { error: 'ไม่พบไฟล์เสียงแยกแทร็กทั้งในเครื่องคอมบ้านและ Google Drive' },
    { status: 404 }
  );
}
