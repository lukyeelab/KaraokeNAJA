import { NextResponse } from 'next/server';
import { isSupabaseConfigured } from '@/lib/data/supabase-client';
import type { WorkerHealthStatus } from '@/lib/types';
import { resolveHomePcWorker } from '@/lib/worker-registry';

export async function GET() {
  const modalUrl = process.env.MODAL_WORKER_URL;
  const homePc = await resolveHomePcWorker();

  const status: WorkerHealthStatus = {
    supabaseConfigured: isSupabaseConfigured(),
    driveConfigured: Boolean(process.env.GAS_WEBAPP_URL && process.env.GAS_SHARED_SECRET),
    homePc: {
      configured: homePc.configured,
      online: homePc.online,
      explicitlyOffline: homePc.explicitlyOffline,
      tunnelConnected: homePc.tunnelConnected,
      workerId: homePc.workerId,
      role: homePc.role,
      onlineCount: homePc.onlineCount,
      idleCount: homePc.idleCount,
      workers: homePc.workers,
      gpu: homePc.gpu,
      vramGb: homePc.vramGb,
      vramProfile: homePc.vramProfile,
      busyLane1: homePc.busyLane1,
      busyLane2: homePc.busyLane2,
      currentTaskLabel: homePc.currentTaskLabel,
      lastSeenAt: homePc.lastSeenAt,
    },
    modal: {
      configured: Boolean(modalUrl),
      note: modalUrl
        ? 'พร้อมสำรองอัตโนมัติ (เฉพาะ Lane 1 เพลงเร่งด่วนเมื่อคอมบ้านปิด)'
        : 'ยังไม่ได้ตั้งค่า MODAL_WORKER_URL',
    },
  };

  return NextResponse.json(status, {
    headers: { 'Cache-Control': 'no-store' },
  });
}
