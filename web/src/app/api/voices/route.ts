import { NextRequest, NextResponse } from 'next/server';
import { verifyHostToken } from '@/lib/data/room-store';
import { resolveAllHomePcWorkers, resolveHomePcWorker } from '@/lib/worker-registry';

const OFFLINE_MSG =
  'AI แยกเสียง & RVC บนคอมที่บ้านปิดอยู่ (OFFLINE) — เปิดแอป BandBox AI Studio บนคอมแล้วกดเริ่มทำงานครับ';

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
  const worker = await resolveHomePcWorker('voice');
  if (!worker.online || !worker.url) {
    return NextResponse.json(
      { ok: false, offline: true, error: OFFLINE_MSG },
      { status: 503, headers: { 'Cache-Control': 'no-store' } }
    );
  }
  try {
    const res = await fetch(`${worker.url}/voices`, {
      headers: workerHeaders(),
      signal: AbortSignal.timeout(10000),
    });
    const data = (await res.json().catch(() => ({ ok: false, error: 'Invalid worker response' }))) as Record<string, unknown>;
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
    return NextResponse.json(payload, {
      status: res.status,
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (err) {
    return NextResponse.json(
      {
        ok: false,
        offline: true,
        error: err instanceof Error ? err.message : OFFLINE_MSG,
      },
      { status: 503 }
    );
  }
}

export async function POST(req: NextRequest) {
  const sp = req.nextUrl.searchParams;
  const modeParam = sp.get('mode');
  const roomCode = (sp.get('roomCode') || '').trim().toUpperCase();
  if (!(await authorizeHost(req, roomCode))) {
    return NextResponse.json({ ok: false, error: 'Host authorization required' }, { status: 403 });
  }

  if (modeParam === 'pull-drive') {
    const force = sp.get('force') === 'true';
    const cluster = await resolveAllHomePcWorkers();
    const targets = cluster.nodes.filter((n) => n.online && n.url && n.rvcReady !== false);
    if (targets.length === 0) {
      return NextResponse.json({ ok: false, offline: true, error: OFFLINE_MSG }, { status: 503 });
    }
    try {
      const results = await Promise.all(
        targets.map(async (node) => {
          try {
            const target = `${node.url}/voices/pull-drive${force ? '?force=true' : ''}`;
            const res = await fetch(target, {
              method: 'POST',
              headers: workerHeaders(),
              signal: AbortSignal.timeout(120000),
            });
            const data = (await res.json().catch(() => ({ ok: false }))) as {
              ok?: boolean;
              downloaded?: string[];
              alreadyLocal?: string[];
              error?: string;
            };
            return { workerId: node.workerId, ok: res.ok && Boolean(data.ok), data };
          } catch (err) {
            return {
              workerId: node.workerId,
              ok: false,
              data: { error: err instanceof Error ? err.message : 'pull failed' },
            };
          }
        })
      );
      const downloadedSet = new Set<string>();
      const alreadyLocalSet = new Set<string>();
      let anyOk = false;
      for (const r of results) {
        if (r.ok) anyOk = true;
        for (const id of r.data.downloaded || []) downloadedSet.add(id);
        for (const id of r.data.alreadyLocal || []) alreadyLocalSet.add(id);
      }
      return NextResponse.json(
        {
          ok: anyOk,
          downloaded: Array.from(downloadedSet),
          alreadyLocal: Array.from(alreadyLocalSet),
          syncedNodes: results.map((r) => ({ workerId: r.workerId, ok: r.ok })),
        },
        { status: anyOk ? 200 : 502 }
      );
    } catch (err) {
      return NextResponse.json(
        { ok: false, error: err instanceof Error ? err.message : 'ดึงโมเดลเสียงจาก Google Drive ไม่สำเร็จ' },
        { status: 502 }
      );
    }
  }

  const routingPurpose = modeParam === 'sync-drive' ? 'voice' : 'voice_work';
  const worker = await resolveHomePcWorker(routingPurpose);
  if (!worker.online || !worker.url) {
    return NextResponse.json({ ok: false, offline: true, error: OFFLINE_MSG }, { status: 503 });
  }

  if (modeParam === 'resume') {
    const voiceId = (sp.get('voiceId') || '').trim();
    if (!voiceId) {
      return NextResponse.json({ ok: false, error: 'Missing voiceId' }, { status: 400 });
    }
    const reclean = sp.get('reclean') === 'true';
    try {
      const target = `${worker.url}/voices/${encodeURIComponent(voiceId)}/resume${reclean ? '?reclean=true' : ''}`;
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
      const target = `${worker.url}/voices/${encodeURIComponent(voiceId)}/sync-drive`;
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
    const target = `${worker.url}/voices/${mode}`;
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
  const sp = req.nextUrl.searchParams;
  const voiceId = (sp.get('voiceId') || '').trim();
  const roomCode = (sp.get('roomCode') || '').trim().toUpperCase();
  if (!voiceId) {
    return NextResponse.json({ ok: false, error: 'Missing voiceId' }, { status: 400 });
  }
  if (!(await authorizeHost(req, roomCode))) {
    return NextResponse.json({ ok: false, error: 'Host authorization required' }, { status: 403 });
  }

  const cluster = await resolveAllHomePcWorkers();
  const targets = cluster.nodes.filter((n) => n.online && n.url && n.rvcReady !== false);
  if (targets.length === 0) {
    return NextResponse.json({ ok: false, offline: true, error: OFFLINE_MSG }, { status: 503 });
  }

  try {
    const results = await Promise.all(
      targets.map(async (node) => {
        try {
          const res = await fetch(`${node.url}/voices/${encodeURIComponent(voiceId)}`, {
            method: 'DELETE',
            headers: workerHeaders(),
            signal: AbortSignal.timeout(15000),
          });
          const data = (await res.json().catch(() => ({ ok: false }))) as Record<string, unknown>;
          return { status: res.status, ok: res.ok, data };
        } catch {
          return { status: 502, ok: false, data: { ok: false } };
        }
      })
    );
    const firstOk = results.find((r) => r.ok);
    if (firstOk) {
      return NextResponse.json(firstOk.data, { status: firstOk.status });
    }
    const first = results[0];
    return NextResponse.json(first?.data || { ok: false }, { status: first?.status || 502 });
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : 'ลบโมเดลไม่สำเร็จ' },
      { status: 502 }
    );
  }
}
