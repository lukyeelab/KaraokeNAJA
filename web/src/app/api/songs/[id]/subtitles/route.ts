import { NextRequest, NextResponse } from 'next/server';
import { getSongById, verifyHostToken } from '@/lib/data/room-store';
import { getServerDriveAccessToken } from '@/lib/drive/server-drive';
import type { SyncedLine } from '@/lib/types';
import { resolveHomePcWorker } from '@/lib/worker-registry';

function formatLinesToLrc(lines: SyncedLine[]): string {
  const out: string[] = [];
  for (const ln of lines) {
    const text = (ln.text || '').trim();
    if (!text) continue;
    const sec = Math.max(0, Number(ln.start) || 0);
    const totalCs = Math.round(sec * 100);
    const mins = Math.floor(totalCs / 6000);
    const secs = Math.floor((totalCs % 6000) / 100);
    const cs = totalCs % 100;
    out.push(
      `[${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(cs).padStart(2, '0')}]${text}`
    );
  }
  return out.length > 0 ? `${out.join('\n')}\n` : '';
}

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  const sp = req.nextUrl.searchParams;
  const roomCode = (sp.get('roomCode') || '').trim().toUpperCase();
  const format = sp.get('format') === 'lrc' ? 'lrc' : 'json';
  const hostToken = req.headers.get('x-host-token') || sp.get('hostToken') || '';

  if (process.env.NEXT_PUBLIC_SUPABASE_URL) {
    const valid = roomCode ? await verifyHostToken(roomCode, hostToken) : false;
    if (!valid) {
      return NextResponse.json({ ok: false, error: 'Host authorization required' }, { status: 403 });
    }
  }

  const song = await getSongById(id);
  if (!song) {
    return NextResponse.json({ ok: false, error: 'Song not found' }, { status: 404 });
  }

  const subMeta = song.driveFiles?.subtitles;
  const driveFileId = format === 'lrc' ? subMeta?.lrcFileId : subMeta?.jsonFileId;

  const tryHomePcSubtitles = async (): Promise<NextResponse | null> => {
    const worker = await resolveHomePcWorker();
    if (!worker.online || !worker.url) return null;
    try {
      const headers: Record<string, string> = {};
      if (process.env.WORKER_AUTH_TOKEN) {
        headers.Authorization = `Bearer ${process.env.WORKER_AUTH_TOKEN}`;
      }
      const wRes = await fetch(
        `${worker.url}/subtitles/${encodeURIComponent(song.canonicalKey)}/${format}`,
        {
          method: 'GET',
          headers,
          signal: AbortSignal.timeout(8000),
        }
      );
      if (wRes.ok) {
        if (format === 'lrc') {
          const text = await wRes.text();
          return new NextResponse(text, {
            status: 200,
            headers: {
              'Content-Type': 'text/plain; charset=utf-8',
              'Content-Disposition': `attachment; filename="lyrics.lrc"`,
              'Cache-Control': 'private, max-age=300',
              'X-Subtitles-Source': 'home_pc',
            },
          });
        }
        const lines = (await wRes.json()) as SyncedLine[];
        if (Array.isArray(lines)) {
          return NextResponse.json(
            {
              ok: true,
              lines,
              source: 'home_pc',
              mode: subMeta?.mode ?? null,
              updatedAt: subMeta?.updatedAt ?? null,
            },
            {
              headers: {
                'Cache-Control': 'private, max-age=300',
                'X-Subtitles-Source': 'home_pc',
              },
            }
          );
        }
      }
    } catch {
      // Fall through to next source
    }
    return null;
  };

  const tryGoogleDriveSubtitles = async (): Promise<NextResponse | null> => {
    if (!driveFileId) return null;
    try {
      const token = await getServerDriveAccessToken();
      if (!token) return null;
      const dRes = await fetch(
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(driveFileId)}?alt=media`,
        {
          method: 'GET',
          headers: { Authorization: `Bearer ${token}` },
          redirect: 'follow',
          signal: AbortSignal.timeout(15000),
        }
      );
      if (dRes.ok) {
        if (format === 'lrc') {
          const text = await dRes.text();
          return new NextResponse(text, {
            status: 200,
            headers: {
              'Content-Type': 'text/plain; charset=utf-8',
              'Content-Disposition': `attachment; filename="lyrics.lrc"`,
              'Cache-Control': 'private, max-age=300',
              'X-Subtitles-Source': 'google_drive',
            },
          });
        }
        const lines = (await dRes.json()) as SyncedLine[];
        if (Array.isArray(lines)) {
          return NextResponse.json(
            {
              ok: true,
              lines,
              source: 'google_drive',
              mode: subMeta?.mode ?? null,
              updatedAt: subMeta?.updatedAt ?? null,
            },
            {
              headers: {
                'Cache-Control': 'private, max-age=300',
                'X-Subtitles-Source': 'google_drive',
              },
            }
          );
        }
      }
    } catch {
      // Fall through to next source
    }
    return null;
  };

  // Prefer Google Drive 5TB directly when Drive fileId exists and local cache was purged
  if (driveFileId && !song.driveFiles?.localCached) {
    const driveHit = await tryGoogleDriveSubtitles();
    if (driveHit) return driveHit;
    const homeHit = await tryHomePcSubtitles();
    if (homeHit) return homeHit;
  } else {
    const homeHit = await tryHomePcSubtitles();
    if (homeHit) return homeHit;
    const driveHit = await tryGoogleDriveSubtitles();
    if (driveHit) return driveHit;
  }

  // Priority 3: Legacy Supabase `songs_cache.lyrics_synced` fallback
  const fallbackLines = song.lyricsSynced || [];
  if (format === 'lrc') {
    const lrc = formatLinesToLrc(fallbackLines);
    return new NextResponse(lrc, {
      status: 200,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Disposition': `attachment; filename="lyrics.lrc"`,
        'X-Subtitles-Source': 'supabase',
      },
    });
  }

  return NextResponse.json({
    ok: true,
    lines: fallbackLines,
    source: 'supabase',
    mode: subMeta?.mode ?? null,
    updatedAt: subMeta?.updatedAt ?? null,
  });
}
