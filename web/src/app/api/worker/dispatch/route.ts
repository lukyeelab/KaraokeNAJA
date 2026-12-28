import { NextRequest, NextResponse } from 'next/server';
import { enqueueBackgroundJobSafe, hasCompleteDriveStems } from '@/lib/data/room-store';
import { getSupabaseServerClient } from '@/lib/data/supabase-client';
import type { DriveFilesMap } from '@/lib/types';
import {
  rankIdleDispatchWorkers,
  resolveAllHomePcWorkers,
} from '@/lib/worker-registry';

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

export async function POST(req: NextRequest) {
  const body = (await req.json()) as DispatchBody;
  const lane = body.lane ?? 1;
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (process.env.WORKER_AUTH_TOKEN) {
    headers.Authorization = `Bearer ${process.env.WORKER_AUTH_TOKEN}`;
  }

  // Prevent duplicate dispatches when song is ALREADY separated on Google Drive 5TB
  // OR another PC has already claimed this song in background_jobs
  const sbPre = getSupabaseServerClient();
  if (sbPre && body.song_id && !body.replace_existing) {
    try {
      const requestedFormat = body.audio_format ?? 'flac';
      const { data: songRow } = await sbPre
        .from('songs_cache')
        .select('status, audio_format, drive_files')
        .eq('id', body.song_id)
        .maybeSingle();
      if (songRow?.status === 'ready') {
        const df = songRow.drive_files as DriveFilesMap | null | undefined;
        const formatMatches =
          hasCompleteDriveStems(df, requestedFormat) ||
          (songRow.audio_format === requestedFormat && hasCompleteDriveStems(df));
        if (formatMatches) {
          return NextResponse.json({
            ok: true,
            tier: 'already_on_drive',
            lane,
            note: 'เพลงนี้แยก 4 แทร็กและอยู่บน Google Drive 5TB เรียบร้อยแล้ว',
          });
        }
      }

      const { data: existingJob } = await sbPre
        .from('background_jobs')
        .select('status, worker_id')
        .eq('song_id', body.song_id)
        .maybeSingle();
      if (existingJob?.status === 'claimed') {
        return NextResponse.json({
          ok: true,
          tier: 'already_claimed',
          lane,
          workerId: existingJob.worker_id ?? undefined,
          note: existingJob.worker_id
            ? `เครื่อง ${existingJob.worker_id} กำลังแยกเสียงเพลงนี้อยู่แล้ว`
            : 'กำลังแยกเสียงเพลงนี้อยู่บนเครื่อง AI แล้ว',
        });
      }
    } catch {
      // Non-fatal pre-check; worker `/process` also performs atomic claim
    }
  }

  // Tier 2: Load-balance across ALL N online Home PCs (1, 2, 3, 4, 5+):
  // Try idle workers first (strongest GPU first, helpers before primary) with `reject_if_busy: true`.
  // If all PCs are busy, fall cleanly to the central Supabase queue so whichever finishes first claims it!
  const cluster = await resolveAllHomePcWorkers();
  const onlineNodes = cluster.nodes.filter((n) => n.online);
  const idleCandidates = rankIdleDispatchWorkers(onlineNodes);

  for (const node of idleCandidates) {
    if (!node.url) continue;
    try {
      const res = await fetch(`${node.url}/process`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ ...body, reject_if_busy: true }),
        signal: AbortSignal.timeout(10000),
      });
      if (res.ok) {
        const workerData = (await res.json().catch(() => ({}))) as {
          alreadyClaimedBy?: string;
        };
        if (workerData?.alreadyClaimedBy) {
          return NextResponse.json({
            ok: true,
            tier: 'already_claimed',
            lane,
            workerId: workerData.alreadyClaimedBy,
            onlineCount: onlineNodes.length,
            worker: workerData,
            note: `เครื่อง ${workerData.alreadyClaimedBy} กำลังแยกเสียงเพลงนี้อยู่แล้ว`,
          });
        }
        return NextResponse.json({
          ok: true,
          tier: 'home_pc',
          lane,
          workerId: node.workerId,
          role: node.role,
          gpu: node.gpu,
          onlineCount: onlineNodes.length,
          worker: workerData,
          note:
            onlineNodes.length > 1
              ? `ส่งเข้าเครื่อง ${node.workerId} (${node.gpu || 'GPU'}) แล้ว • ออนไลน์ช่วยกัน ${onlineNodes.length} เครื่อง`
              : undefined,
        });
      }
      // 409 means this node just became busy — loop continues to try next idle PC!
    } catch {
      // Node unreachable — try next idle PC or fall through to Supabase queue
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
  // (works from Vercel even without Cloudflare Tunnel or port forwarding, while NEVER overwriting an active `claimed` job!)
  const sb = getSupabaseServerClient();
  if (sb && body.song_id) {
    try {
      const jobRes = await enqueueBackgroundJobSafe(sb, {
        songId: body.song_id,
        lane: 1,
        priority: 10,
        audioFormat: body.audio_format ?? 'flac',
        replaceExisting: Boolean(body.replace_existing),
      });
      if (jobRes.alreadyClaimedBy) {
        return NextResponse.json({
          ok: true,
          tier: 'already_claimed',
          lane: 1,
          workerId: jobRes.alreadyClaimedBy,
          onlineCount: onlineNodes.length,
          note: `เครื่อง ${jobRes.alreadyClaimedBy} กำลังแยกเสียงเพลงนี้อยู่แล้ว`,
        });
      }
      if (jobRes.alreadyDone) {
        return NextResponse.json({
          ok: true,
          tier: 'already_on_drive',
          lane: 1,
          onlineCount: onlineNodes.length,
          note: 'เพลงนี้แยกเสียงเสร็จเรียบร้อยแล้ว',
        });
      }
      if (jobRes.enqueued) {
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
            workerOffline: onlineNodes.length === 0,
            onlineCount: onlineNodes.length,
            note:
              onlineNodes.length > 1
                ? `ส่งเข้าคิวกลาง Supabase แล้ว — เครื่องที่ว่างก่อนจากทั้งหมด ${onlineNodes.length} เครื่องจะดึงไปแยกอัตโนมัติใน ~4 วินาที`
                : onlineNodes.length === 1
                  ? 'ส่งเข้าคิวกลาง Supabase แล้ว — คอมที่บ้านจะดึงไปแยก 4 แทร็กให้อัตโนมัติใน ~4 วินาที (~40 วิเสร็จ)'
                  : 'AI แยกเสียงบนคอมที่บ้านกำลัง OFFLINE — บันทึกเพลงลงคิวแล้ว จะแยกเสียงทันทีที่เปิดแอป BandBox AI Studio บนคอมครับ',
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
