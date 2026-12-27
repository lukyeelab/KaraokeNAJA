import { NextRequest, NextResponse } from 'next/server';
import { verifyHostToken } from '@/lib/data/room-store';
import { resolveHomePcWorker } from '@/lib/worker-registry';

export async function POST(req: NextRequest) {
  const worker = await resolveHomePcWorker('voice_work');
  if (!worker.online || !worker.url) {
    return NextResponse.json(
      {
        ok: false,
        offline: true,
        error: 'AI แยกเสียง & RVC บนคอมที่บ้านปิดอยู่ (OFFLINE) — เปิดแอป BandBox AI Studio บนคอมแล้วกดเริ่มทำงานครับ',
      },
      { status: 503 }
    );
  }

  try {
    const body = (await req.json()) as Record<string, unknown> & {
      roomCode?: string;
      hostToken?: string;
    };
    const roomCode = String(body.roomCode || '').trim().toUpperCase();
    const hostToken = req.headers.get('x-host-token') || String(body.hostToken || '');

    if (process.env.NEXT_PUBLIC_SUPABASE_URL) {
      const valid = roomCode ? await verifyHostToken(roomCode, hostToken) : false;
      if (!valid) {
        return NextResponse.json({ ok: false, error: 'Host authorization required' }, { status: 403 });
      }
    }

    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (process.env.WORKER_AUTH_TOKEN) {
      headers.Authorization = `Bearer ${process.env.WORKER_AUTH_TOKEN}`;
    }

    const { roomCode: _rc, hostToken: _ht, ...workerPayload } = body;
    void _rc;
    void _ht;

    const res = await fetch(`${worker.url}/voices/convert-song`, {
      method: 'POST',
      headers,
      body: JSON.stringify(workerPayload),
      signal: AbortSignal.timeout(15000),
    });
    const data = (await res.json().catch(() => ({ ok: false, error: 'Worker convert failed' }))) as Record<string, unknown>;
    const payload =
      res.ok && data && typeof data === 'object'
        ? {
            ...data,
            workerMeta: {
              workerId: worker.workerId,
              role: worker.role,
              gpu: worker.gpu,
            },
          }
        : data;
    return NextResponse.json(payload, { status: res.status });
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : 'ส่งคำสั่งแปลงเสียงไม่สำเร็จ' },
      { status: 502 }
    );
  }
}
