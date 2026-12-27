import { NextRequest, NextResponse } from 'next/server';
import { getSongById, patchSongDriveFiles, verifyHostToken } from '@/lib/data/room-store';
import { trashDriveFiles } from '@/lib/drive/server-drive';
import { resolveHomePcWorker } from '@/lib/worker-registry';

const SAFE_COVER_RE = /^[a-z0-9_-]{2,64}$/;

export async function DELETE(req: NextRequest) {
  try {
    const sp = req.nextUrl.searchParams;
    const body = (await req.json().catch(() => ({}))) as {
      roomCode?: string;
      hostToken?: string;
      songId?: string;
      coverId?: string;
    };

    const roomCode = String(body.roomCode || sp.get('roomCode') || '').trim().toUpperCase();
    const hostToken =
      req.headers.get('x-host-token') || String(body.hostToken || sp.get('hostToken') || '');
    const songId = String(body.songId || sp.get('songId') || '').trim();
    const coverId = String(body.coverId || sp.get('coverId') || '').trim().toLowerCase();

    if (process.env.NEXT_PUBLIC_SUPABASE_URL) {
      const valid = roomCode ? await verifyHostToken(roomCode, hostToken) : false;
      if (!valid) {
        return NextResponse.json({ ok: false, error: 'Host authorization required' }, { status: 403 });
      }
    }

    if (!songId || !SAFE_COVER_RE.test(coverId)) {
      return NextResponse.json({ ok: false, error: 'Invalid songId or coverId' }, { status: 400 });
    }

    const song = await getSongById(songId);
    if (!song) {
      return NextResponse.json({ ok: false, error: 'Song not found' }, { status: 404 });
    }

    const existingCovers = song.driveFiles?.voiceCovers || {};
    const target = existingCovers[coverId];
    if (!target) {
      return NextResponse.json({ ok: false, error: 'Voice cover version not found' }, { status: 404 });
    }

    // 1. Remove from Supabase songs_cache.drive_files.voiceCovers immediately
    await patchSongDriveFiles(songId, (current) => {
      const nextCovers = { ...(current.voiceCovers || {}) };
      delete nextCovers[coverId];
      return {
        ...current,
        voiceCovers: nextCovers,
      };
    });

    // 2. Trash both vocal stem & full MP3 cover files on Google Drive 5TB (works even if Home PC is offline!)
    const driveIds = [target.fileId, target.fullCoverFileId].filter(
      (fid): fid is string => Boolean(fid && fid.trim())
    );
    const trashedDriveIds = await trashDriveFiles(driveIds);

    // 3. Best-effort cleanup of local worker cache files when Home PC is online
    let deletedLocal: string[] = [];
    const worker = await resolveHomePcWorker('voice');
    if (worker.online && worker.url) {
      try {
        const headers: Record<string, string> = {};
        if (process.env.WORKER_AUTH_TOKEN) {
          headers.Authorization = `Bearer ${process.env.WORKER_AUTH_TOKEN}`;
        }
        const audioFormat = target.audioFormat || song.audioFormat || 'flac';
        const wRes = await fetch(
          `${worker.url}/voices/covers/${encodeURIComponent(song.canonicalKey)}/${encodeURIComponent(audioFormat)}/${encodeURIComponent(coverId)}`,
          {
            method: 'DELETE',
            headers,
            signal: AbortSignal.timeout(8000),
          }
        );
        if (wRes.ok) {
          const wData = (await wRes.json().catch(() => ({}))) as { deletedLocal?: string[] };
          if (Array.isArray(wData.deletedLocal)) deletedLocal = wData.deletedLocal;
        }
      } catch {
        // Non-blocking: local disk cleanup will be skipped if Home PC is unreachable
      }
    }

    return NextResponse.json({
      ok: true,
      songId,
      deletedCoverId: coverId,
      trashedDriveIds,
      deletedLocal,
    });
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : 'ลบเวอร์ชันเสียงไม่สำเร็จ' },
      { status: 500 }
    );
  }
}
