import { NextRequest, NextResponse } from 'next/server';
import { verifyHostToken } from '@/lib/data/room-store';

export async function POST(req: NextRequest) {
  const gasUrl = process.env.GAS_WEBAPP_URL;
  const gasSecret = process.env.GAS_SHARED_SECRET;

  if (!gasUrl || !gasSecret) {
    return NextResponse.json(
      { ok: false, error: 'Google Drive Gateway (GAS_WEBAPP_URL) is not configured yet' },
      { status: 503 }
    );
  }

  try {
    const body = (await req.json()) as {
      action: 'initResumableUpload' | 'getHostToken' | 'deleteFiles' | 'ping';
      roomCode?: string;
      hostToken?: string;
      canonicalKey?: string;
      songFolderLabel?: string;
      stemName?: string;
      fileName?: string;
      mimeType?: string;
      fileSize?: number;
      replaceExisting?: boolean;
      fileIds?: string[];
    };

    // Host token is strictly required before minting a drive.file download token or deleting files
    if (body.action === 'getHostToken' || body.action === 'deleteFiles') {
      const valid = body.roomCode ? await verifyHostToken(body.roomCode, body.hostToken) : false;
      if (!valid) {
        return NextResponse.json({ ok: false, error: 'Host authorization required' }, { status: 403 });
      }
    }

    const origin =
      req.headers.get('origin') ||
      process.env.NEXT_PUBLIC_APP_ORIGIN ||
      req.nextUrl.origin;

    const payload: Record<string, unknown> = {
      secret: gasSecret,
      action: body.action,
      canonicalKey: body.canonicalKey,
      songFolderLabel: body.songFolderLabel,
      stemName: body.stemName,
      fileName: body.fileName,
      mimeType: body.mimeType,
      fileSize: body.fileSize,
      replaceExisting: body.replaceExisting,
      fileIds: body.fileIds,
      origin,
    };

    const res = await fetch(gasUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      redirect: 'follow',
      signal: AbortSignal.timeout(20000),
    });

    const data = await res.json();
    return NextResponse.json(data, { status: res.ok ? 200 : 502 });
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : 'Drive session error' },
      { status: 502 }
    );
  }
}
