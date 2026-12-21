import { NextRequest, NextResponse } from 'next/server';
import { verifyHostToken } from '@/lib/data/room-store';

function workerHeaders(): Record<string, string> {
  const headers: Record<string, string> = {};
  if (process.env.WORKER_AUTH_TOKEN) {
    headers.Authorization = `Bearer ${process.env.WORKER_AUTH_TOKEN}`;
  }
  return headers;
}

async function authorizeHost(req: NextRequest, roomCode: string): Promise<boolean> {
  if (!process.env.NEXT_PUBLIC_SUPABASE_URL) return true;
  const hostToken =
    req.headers.get('x-host-token') || req.nextUrl.searchParams.get('hostToken') || '';
  return roomCode ? verifyHostToken(roomCode, hostToken) : false;
}

export async function GET() {
  const homePcUrl = process.env.HOME_PC_WORKER_URL;
  if (!homePcUrl) {
    return NextResponse.json(
      { ok: false, error: 'HOME_PC_WORKER_URL ยังไม่ได้ตั้งค่า' },
      { status: 503 }
    );
  }
  try {
    const res = await fetch(`${homePcUrl.replace(/\/$/, '')}/voices`, {
      headers: workerHeaders(),
      signal: AbortSignal.timeout(8000),
    });
    const data = await res.json().catch(() => ({ ok: false, error: 'Invalid worker response' }));
    return NextResponse.json(data, {
      status: res.status,
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (err) {
    return NextResponse.json(
      {
        ok: false,
        error: err instanceof Error ? err.message : 'ไม่สามารถเชื่อมต่อคอมที่บ้าน (GPU Worker) ได้',
      },
      { status: 503 }
    );
  }
}

export async function POST(req: NextRequest) {
  const homePcUrl = process.env.HOME_PC_WORKER_URL;
  if (!homePcUrl) {
    return NextResponse.json(
      { ok: false, error: 'HOME_PC_WORKER_URL ยังไม่ได้ตั้งค่า' },
      { status: 503 }
    );
  }

  const sp = req.nextUrl.searchParams;
  const modeParam = sp.get('mode');
  const roomCode = (sp.get('roomCode') || '').trim().toUpperCase();
  if (!(await authorizeHost(req, roomCode))) {
    return NextResponse.json({ ok: false, error: 'Host authorization required' }, { status: 403 });
  }

  if (modeParam === 'resume') {
    const voiceId = (sp.get('voiceId') || '').trim();
    if (!voiceId) {
      return NextResponse.json({ ok: false, error: 'Missing voiceId' }, { status: 400 });
    }
    const reclean = sp.get('reclean') === 'true';
    try {
      const target = `${homePcUrl.replace(/\/$/, '')}/voices/${encodeURIComponent(voiceId)}/resume${reclean ? '?reclean=true' : ''}`;
      const res = await fetch(target, {
        method: 'POST',
        headers: workerHeaders(),
        signal: AbortSignal.timeout(30000),
      });
      const data = await res.json().catch(() => ({ ok: false, error: 'Worker resume failed' }));
      return NextResponse.json(data, { status: res.status });
    } catch (err) {
      return NextResponse.json(
        { ok: false, error: err instanceof Error ? err.message : 'สั่งเทรนต่อไม่สำเร็จ' },
        { status: 502 }
      );
    }
  }

  if (modeParam === 'sync-drive') {
    const voiceId = (sp.get('voiceId') || '').trim();
    if (!voiceId) {
      return NextResponse.json({ ok: false, error: 'Missing voiceId' }, { status: 400 });
    }
    try {
      const target = `${homePcUrl.replace(/\/$/, '')}/voices/${encodeURIComponent(voiceId)}/sync-drive`;
      const res = await fetch(target, {
        method: 'POST',
        headers: workerHeaders(),
        signal: AbortSignal.timeout(120000),
      });
      const data = await res.json().catch(() => ({ ok: false, error: 'Worker Drive sync failed' }));
      return NextResponse.json(data, { status: res.status });
    } catch (err) {
      return NextResponse.json(
        { ok: false, error: err instanceof Error ? err.message : 'ซิงก์โมเดลขึ้น Google Drive ไม่สำเร็จ' },
        { status: 502 }
      );
    }
  }

  const mode = modeParam === 'train' ? 'train' : 'import';

  try {
    const formData = await req.formData();
    const target = `${homePcUrl.replace(/\/$/, '')}/voices/${mode}`;
    const res = await fetch(target, {
      method: 'POST',
      headers: workerHeaders(),
      body: formData,
      signal: AbortSignal.timeout(120000),
    });
    const data = await res.json().catch(() => ({ ok: false, error: 'Worker upload failed' }));
    return NextResponse.json(data, { status: res.status });
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : 'อัปโหลดไปยัง GPU Worker ไม่สำเร็จ' },
      { status: 502 }
    );
  }
}

export async function DELETE(req: NextRequest) {
  const homePcUrl = process.env.HOME_PC_WORKER_URL;
  if (!homePcUrl) {
    return NextResponse.json(
      { ok: false, error: 'HOME_PC_WORKER_URL ยังไม่ได้ตั้งค่า' },
      { status: 503 }
    );
  }

  const sp = req.nextUrl.searchParams;
  const voiceId = (sp.get('voiceId') || '').trim();
  const roomCode = (sp.get('roomCode') || '').trim().toUpperCase();
  if (!voiceId) {
    return NextResponse.json({ ok: false, error: 'Missing voiceId' }, { status: 400 });
  }
  if (!(await authorizeHost(req, roomCode))) {
    return NextResponse.json({ ok: false, error: 'Host authorization required' }, { status: 403 });
  }

  try {
    const res = await fetch(
      `${homePcUrl.replace(/\/$/, '')}/voices/${encodeURIComponent(voiceId)}`,
      {
        method: 'DELETE',
        headers: workerHeaders(),
        signal: AbortSignal.timeout(15000),
      }
    );
    const data = await res.json().catch(() => ({ ok: false }));
    return NextResponse.json(data, { status: res.status });
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : 'ลบโมเดลไม่สำเร็จ' },
      { status: 502 }
    );
  }
}
