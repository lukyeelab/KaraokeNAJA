import { NextRequest, NextResponse } from 'next/server';
import { verifyHostToken } from '@/lib/data/room-store';
import { createWorkerUploadTicket, resolveHomePcWorker } from '@/lib/worker-registry';

export async function POST(req: NextRequest) {
  const body = (await req.json().catch(() => ({}))) as {
    roomCode?: string;
    hostToken?: string;
  };
  const roomCode = String(body.roomCode || req.nextUrl.searchParams.get('roomCode') || '')
    .trim()
    .toUpperCase();
  const hostToken = req.headers.get('x-host-token') || String(body.hostToken || '');

  if (process.env.NEXT_PUBLIC_SUPABASE_URL) {
    const valid = roomCode ? await verifyHostToken(roomCode, hostToken) : false;
    if (!valid) {
      return NextResponse.json({ ok: false, error: 'Host authorization required' }, { status: 403 });
    }
  }

  const worker = await resolveHomePcWorker('voice_work');
  if (!worker.online) {
    return NextResponse.json(
      {
        ok: false,
        directUpload: false,
        workerOnline: false,
        error: 'AI แยกเสียง & RVC บนคอมที่บ้านกำลัง OFFLINE — เปิดแอป BandBox AI Studio บนคอมแล้วกดเริ่มทำงานครับ',
      },
      { status: 503 }
    );
  }

  if (!worker.publicUrl) {
    return NextResponse.json({
      ok: true,
      directUpload: false,
      workerOnline: true,
    });
  }

  return NextResponse.json({
    ok: true,
    directUpload: true,
    workerOnline: true,
    uploadBaseUrl: worker.publicUrl,
    ticket: createWorkerUploadTicket(600),
  });
}
