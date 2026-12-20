import { NextRequest, NextResponse } from 'next/server';
import { updateRoomSettings, verifyHostToken } from '@/lib/data/room-store';
import type { RoomSettings } from '@/lib/types';

export async function PATCH(
  req: NextRequest,
  context: { params: Promise<{ code: string }> }
) {
  try {
    const { code } = await context.params;
    const body = (await req.json()) as { hostToken?: string; settings?: Partial<RoomSettings> };

    const isHost = await verifyHostToken(code, body.hostToken);
    if (!isHost) {
      return NextResponse.json({ error: 'Host authorization required' }, { status: 403 });
    }

    const room = await updateRoomSettings(code, body.settings || {});
    return NextResponse.json({ room });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Failed to update settings' },
      { status: 400 }
    );
  }
}
