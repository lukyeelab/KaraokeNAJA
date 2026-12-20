import { NextRequest, NextResponse } from 'next/server';

interface DispatchBody {
  song_id: string;
  canonical_key: string;
  source_url: string;
  title?: string;
  artist?: string;
  audio_format?: 'flac' | 'opus' | 'wav';
  replace_existing?: boolean;
  lane?: 1 | 2;
}

async function isHomePcAlive(baseUrl: string): Promise<boolean> {
  try {
    const res = await fetch(`${baseUrl.replace(/\/$/, '')}/health`, {
      signal: AbortSignal.timeout(1500),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function POST(req: NextRequest) {
  const body = (await req.json()) as DispatchBody;
  const lane = body.lane ?? 1;
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (process.env.WORKER_AUTH_TOKEN) {
    headers.Authorization = `Bearer ${process.env.WORKER_AUTH_TOKEN}`;
  }

  // Tier 2: Try Home PC (GTX 1060 6GB / Future 12GB via Cloudflare Tunnel) FIRST
  const homePcUrl = process.env.HOME_PC_WORKER_URL;
  if (homePcUrl && (await isHomePcAlive(homePcUrl))) {
    try {
      const res = await fetch(`${homePcUrl.replace(/\/$/, '')}/process`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10000),
      });
      if (res.ok) {
        const workerData = await res.json().catch(() => ({}));
        return NextResponse.json({ ok: true, tier: 'home_pc', lane, worker: workerData });
      }
    } catch {
      // Fall through to Tier 3 if Lane 1
    }
  }

  // Cost Protection Rule: NEVER dispatch Lane 2 (deleted/far-queue wishlist) to Modal Cloud GPU!
  if (lane !== 1) {
    return NextResponse.json({
      ok: true,
      tier: 'queued_for_home_pc_idle',
      lane: 2,
      note: 'Lane 2 wishlist songs wait for Home PC idle and are never dispatched to Modal Cloud GPU.',
    });
  }

  // Tier 3: Fallback to Modal Serverless Cloud GPU (Lane 1 urgent ONLY)
  const modalUrl = process.env.MODAL_WORKER_URL;
  if (modalUrl) {
    try {
      const res = await fetch(modalUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({ ...body, lane: 1 }),
      });
      if (res.ok) {
        return NextResponse.json({ ok: true, tier: 'modal', lane: 1 });
      }
    } catch (err) {
      return NextResponse.json(
        { ok: false, error: err instanceof Error ? err.message : 'Modal dispatch failed' },
        { status: 502 }
      );
    }
  }

  return NextResponse.json(
    {
      ok: false,
      tier: null,
      note: 'No remote GPU worker configured/online (Home PC off & Modal unset). Song remains queued.',
    },
    { status: 503 }
  );
}
