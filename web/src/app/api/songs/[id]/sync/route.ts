import { NextRequest, NextResponse } from 'next/server';
import { getSongById, patchSongDriveFiles, verifyHostToken } from '@/lib/data/room-store';
import { resolveHomePcWorker } from '@/lib/worker-registry';

export async function PATCH(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await context.params;
    const body = (await req.json()) as {
      roomCode?: string;
      hostToken?: string;
      lyricsOffsetMs?: number;
    };
    const roomCode = String(body.roomCode || '').trim().toUpperCase();
    const hostToken = req.headers.get('x-host-token') || String(body.hostToken || '');

    if (process.env.NEXT_PUBLIC_SUPABASE_URL) {
      const valid = roomCode ? await verifyHostToken(roomCode, hostToken) : false;
      if (!valid) {
        return NextResponse.json({ ok: false, error: 'Host authorization required' }, { status: 403 });
      }
    }

    const rawOffset = Number(body.lyricsOffsetMs);
    if (!Number.isFinite(rawOffset)) {
      return NextResponse.json({ ok: false, error: 'Invalid lyricsOffsetMs' }, { status: 400 });
    }
    const clamped = Math.max(-180000, Math.min(180000, Math.round(rawOffset)));

    const updated = await patchSongDriveFiles(id, (current) => ({
      ...current,
      lyricsOffsetMs: clamped,
    }));
    if (!updated) {
      return NextResponse.json({ ok: false, error: 'Song not found' }, { status: 404 });
    }

    return NextResponse.json({
      ok: true,
      songId: id,
      lyricsOffsetMs: clamped,
    });
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : 'Failed to save sync offset' },
      { status: 500 }
    );
  }
}

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await context.params;
    const body = (await req.json().catch(() => ({}))) as {
      roomCode?: string;
      hostToken?: string;
      mode?: 'concert' | 'auto' | 'studio' | 'whisper';
      customLyrics?: string;
    };
    const roomCode = String(body.roomCode || '').trim().toUpperCase();
    const hostToken = req.headers.get('x-host-token') || String(body.hostToken || '');

    if (process.env.NEXT_PUBLIC_SUPABASE_URL) {
      const valid = roomCode ? await verifyHostToken(roomCode, hostToken) : false;
      if (!valid) {
        return NextResponse.json({ ok: false, error: 'Host authorization required' }, { status: 403 });
      }
    }

    const song = await getSongById(id);
    if (!song) {
      return NextResponse.json({ ok: false, error: 'ไม่พบเพลงนี้ในระบบ' }, { status: 404 });
    }
    if (song.status !== 'ready') {
      return NextResponse.json(
        { ok: false, error: 'กรุณาแยก 5 แทร็กของเพลงนี้ให้เสร็จก่อนสั่ง AI จับซับคอนเสิร์ตครับ' },
        { status: 400 }
      );
    }

    const worker = await resolveHomePcWorker();
    if (!worker.online || !worker.url) {
      return NextResponse.json(
        {
          ok: false,
          offline: true,
          error:
            'AI แยกเสียงบนคอมที่บ้านปิดอยู่ (OFFLINE) — เปิดแอป BandBox AI Studio บนคอมเพื่อสั่ง AI จับซับคอนเสิร์ตใหม่',
        },
        { status: 503 }
      );
    }

    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (process.env.WORKER_AUTH_TOKEN) {
      headers.Authorization = `Bearer ${process.env.WORKER_AUTH_TOKEN}`;
    }

    const mode =
      body.mode === 'studio' ||
      body.mode === 'auto' ||
      body.mode === 'concert' ||
      body.mode === 'whisper'
        ? body.mode
        : 'concert';
    const customLyrics =
      typeof body.customLyrics === 'string' && body.customLyrics.trim()
        ? body.customLyrics.trim().slice(0, 20000)
        : undefined;

    const res = await fetch(`${worker.url}/realign-lyrics`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        song_id: song.id,
        canonical_key: song.canonicalKey,
        title: song.title,
        artist: song.artist,
        audio_format: song.audioFormat || 'flac',
        youtube_id: song.youtubeId,
        mode,
        ...(customLyrics ? { custom_lyrics: customLyrics } : {}),
      }),
      signal: AbortSignal.timeout(120000),
    });

    const data = await res.json().catch(() => ({ ok: false, error: 'AI realign failed' }));
    return NextResponse.json(data, { status: res.status });
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : 'สั่ง AI จับซับคอนเสิร์ตไม่สำเร็จ' },
      { status: 502 }
    );
  }
}
