import { NextResponse } from 'next/server';
import { isSupabaseConfigured } from '@/lib/data/supabase-client';
import type { WorkerHealthStatus } from '@/lib/types';

export async function GET() {
  const homePcUrl = process.env.HOME_PC_WORKER_URL;
  const modalUrl = process.env.MODAL_WORKER_URL;

  const status: WorkerHealthStatus = {
    supabaseConfigured: isSupabaseConfigured(),
    driveConfigured: Boolean(process.env.GAS_WEBAPP_URL && process.env.GAS_SHARED_SECRET),
    homePc: {
      configured: Boolean(homePcUrl),
      online: false,
    },
    modal: {
      configured: Boolean(modalUrl),
      note: modalUrl
        ? 'พร้อมสำรองอัตโนมัติ (เฉพาะ Lane 1 เพลงเร่งด่วนเมื่อคอมบ้านปิด)'
        : 'ยังไม่ได้ตั้งค่า MODAL_WORKER_URL',
    },
  };

  if (homePcUrl) {
    try {
      const res = await fetch(`${homePcUrl.replace(/\/$/, '')}/health`, {
        signal: AbortSignal.timeout(1500),
      });
      if (res.ok) {
        const health = (await res.json()) as {
          gpu?: string;
          vram_gb?: number;
          vram_profile?: string;
          busy_lane1?: boolean;
          busy_lane2?: boolean;
        };
        status.homePc = {
          configured: true,
          online: true,
          gpu: health.gpu,
          vramGb: health.vram_gb,
          vramProfile: health.vram_profile,
          busyLane1: health.busy_lane1,
          busyLane2: health.busy_lane2,
        };
      }
    } catch {
      status.homePc.online = false;
    }
  }

  return NextResponse.json(status, {
    headers: { 'Cache-Control': 'no-store' },
  });
}
