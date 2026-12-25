import { NextRequest, NextResponse } from 'next/server';
import { getSupabaseServerClient } from '@/lib/data/supabase-client';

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

  // Fallback: enqueue/reset in Supabase `background_jobs` so Home PC worker claims within ~4s
  // (works from Vercel even without Cloudflare Tunnel or port forwarding!)
  const sb = getSupabaseServerClient();
  if (sb && body.song_id) {
    try {
      const { error: jobErr } = await sb.from('background_jobs').upsert(
        {
          song_id: body.song_id,
          lane: 1,
          priority: 10,
          audio_format: body.audio_format ?? 'flac',
          replace_existing: Boolean(body.replace_existing),
          status: 'pending',
          last_error: null,
        },
        { onConflict: 'song_id' }
      );
      if (!jobErr) {
        let songQuery = sb
          .from('songs_cache')
          .update({ status: 'pending', error_message: null })
          .eq('id', body.song_id);
        if (!body.replace_existing) {
          songQuery = songQuery.in('status', ['pending', 'failed']);
        }
        await songQuery;
        return NextResponse.json(
          {
            ok: true,
            tier: 'supabase_queue',
            lane: 1,
            note: 'ส่งเข้าคิวกลาง Supabase แล้ว — คอมที่บ้าน (GTX 1060) จะดึงไปแยก 4 แทร็กให้อัตโนมัติใน ~4 วินาที (~40 วิเสร็จ)',
          },
          { status: 202 }
        );
      }
    } catch {
      // Fall through to 503 if Supabase is temporarily unreachable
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
