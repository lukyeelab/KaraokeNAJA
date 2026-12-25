import { NextRequest, NextResponse } from 'next/server';
import {
  addSongToQueue,
  checkGuestPriorityJumpQuota,
  getRoomByCode,
  getRoomQueue,
  getSongById,
  mutateQueueItem,
  verifyHostToken,
} from '@/lib/data/room-store';
import type { AudioFormat, QueueMode } from '@/lib/types';

async function triggerLane1Dispatch(origin: string, payload: Record<string, unknown>) {
  try {
    await fetch(`${origin}/api/worker/dispatch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch {
    // Worker may be offline or unconfigured in local demo mode; song stays pending safely
  }
}

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ code: string }> }
) {
  try {
    const { code } = await context.params;
    const roleParam = req.nextUrl.searchParams.get('role');
    const hostToken = req.headers.get('x-host-token') || req.nextUrl.searchParams.get('hostToken');

    let role: 'host' | 'guest' = 'guest';
    if (roleParam === 'host') {
      const valid = await verifyHostToken(code, hostToken);
      if (valid || !process.env.NEXT_PUBLIC_SUPABASE_URL) {
        role = 'host';
      }
    }

    const data = await getRoomQueue(code, role);

    // Crucial Free-Tier Protection:
    // Guests (50-100+ phones) share a 2s Vercel Edge CDN cache so Supabase sees <= 1 query / 2s total!
    const cacheHeader =
      role === 'host'
        ? 'no-store'
        : 'public, s-maxage=2, stale-while-revalidate=5';

    return NextResponse.json(data, {
      headers: {
        'Cache-Control': cacheHeader,
      },
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Room not found' },
      { status: 404 }
    );
  }
}

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ code: string }> }
) {
  try {
    const { code } = await context.params;
    const body = (await req.json()) as {
      sourceInput?: string;
      title?: string;
      artist?: string;
      durationSec?: number;
      requestedBy?: string;
      requestedDeviceId?: string;
      modeOverride?: QueueMode;
      audioFormatOverride?: AudioFormat;
      replaceExisting?: boolean;
      playNext?: boolean;
      hostToken?: string;
    };

    if (!body.sourceInput?.trim()) {
      return NextResponse.json({ error: 'กรุณาใส่ลิงก์ YouTube หรือชื่อเพลง' }, { status: 400 });
    }

    const room = await getRoomByCode(code);
    if (!room) {
      return NextResponse.json({ error: 'Room not found' }, { status: 404 });
    }

    const isHost = await verifyHostToken(code, body.hostToken);
    const wantsPlayNext = Boolean(body.playNext);
    const isGuestJump = wantsPlayNext && !isHost;

    if (isGuestJump) {
      const quota = await checkGuestPriorityJumpQuota(code, {
        requestedDeviceId: body.requestedDeviceId,
        requestedBy: body.requestedBy,
      });
      if (!quota.allowed) {
        return NextResponse.json(
          { error: quota.reason, code: 'PRIORITY_JUMP_LIMIT' },
          { status: 409 }
        );
      }
    }

    const result = await addSongToQueue(code, {
      sourceInput: body.sourceInput,
      title: body.title,
      artist: body.artist,
      durationSec: body.durationSec,
      requestedBy: body.requestedBy,
      requestedDeviceId: body.requestedDeviceId,
      modeOverride: body.modeOverride,
      audioFormatOverride: body.audioFormatOverride,
      replaceExisting: body.replaceExisting,
      playNext: wantsPlayNext,
      isGuestPriorityJump: isGuestJump,
    });

    // Fire-and-forget Lane 1 dispatch ONLY when urgent and not cached
    if (result.enqueuedLane === 1 && result.song.sourceType === 'youtube') {
      void triggerLane1Dispatch(req.nextUrl.origin, {
        song_id: result.song.id,
        canonical_key: result.song.canonicalKey,
        source_url: result.song.sourceUrl,
        title: result.song.title,
        artist: result.song.artist,
        audio_format: result.song.audioFormat,
        replace_existing: body.replaceExisting ?? room.settings.replaceExistingFormat,
        lane: 1,
      });
    }

    return NextResponse.json(result, { status: 201 });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Failed to add song' },
      { status: 400 }
    );
  }
}

export async function PATCH(
  req: NextRequest,
  context: { params: Promise<{ code: string }> }
) {
  try {
    const { code } = await context.params;
    const body = (await req.json()) as {
      action:
        | 'play_next'
        | 'move_up'
        | 'move_down'
        | 'set_playing'
        | 'skip'
        | 'remove'
        | 'reprocess_format';
      queueItemId?: string;
      hostToken?: string;
      requestedDeviceId?: string;
      requestedBy?: string;
      audioFormat?: AudioFormat;
      replaceExisting?: boolean;
    };

    const room = await getRoomByCode(code);
    if (!room) {
      return NextResponse.json({ error: 'Room not found' }, { status: 404 });
    }

    const hostOnlyActions = new Set(['set_playing', 'skip', 'reprocess_format']);
    const isHost = await verifyHostToken(code, body.hostToken);

    if (hostOnlyActions.has(body.action) && !isHost) {
      return NextResponse.json({ error: 'Host authorization required' }, { status: 403 });
    }

    const isGuestJump = body.action === 'play_next' && !isHost;
    if (isGuestJump) {
      const quota = await checkGuestPriorityJumpQuota(code, {
        requestedDeviceId: body.requestedDeviceId,
        requestedBy: body.requestedBy,
      });
      if (!quota.allowed) {
        return NextResponse.json(
          { error: quota.reason, code: 'PRIORITY_JUMP_LIMIT' },
          { status: 409 }
        );
      }
    } else if (!room.settings.allowGuestReorder && !isHost) {
      return NextResponse.json({ error: 'Host disabled guest queue reorder' }, { status: 403 });
    }

    const result = await mutateQueueItem(code, body.action, body.queueItemId, {
      audioFormat: body.audioFormat,
      replaceExisting: body.replaceExisting,
      markGuestPriorityJump: isGuestJump,
      guestDeviceId: body.requestedDeviceId,
      guestRequestedBy: body.requestedBy,
    });

    if (result.promotedToLane1SongId) {
      const promotedSong = await getSongById(result.promotedToLane1SongId);
      if (promotedSong && promotedSong.sourceType === 'youtube') {
        void triggerLane1Dispatch(req.nextUrl.origin, {
          song_id: promotedSong.id,
          canonical_key: promotedSong.canonicalKey,
          source_url: promotedSong.sourceUrl,
          title: promotedSong.title,
          artist: promotedSong.artist,
          audio_format: body.audioFormat ?? promotedSong.audioFormat,
          replace_existing: body.replaceExisting ?? room.settings.replaceExistingFormat,
          lane: 1,
        });
      }
    }

    return NextResponse.json(result);
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Queue update failed' },
      { status: 400 }
    );
  }
}
