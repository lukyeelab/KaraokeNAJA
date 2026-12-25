import crypto from 'node:crypto';
import { getSupabaseServerClient } from './data/supabase-client';

const WORKER_REGISTRY_CODE = '__WORKER_REGISTRY__';
const ONLINE_HEARTBEAT_TTL_MS = 45_000;
const EXPLICIT_OFFLINE_TTL_MS = 24 * 60 * 60 * 1000;

export interface ResolvedHomePcWorker {
  configured: boolean;
  online: boolean;
  explicitlyOffline: boolean;
  tunnelConnected: boolean;
  /** URL for Next.js server-side fetch calls (prefers localhost when running on same PC, else Tunnel URL). */
  url: string | null;
  /** Public HTTPS Tunnel URL reachable directly from any browser (used for >4.5MB RVC uploads/downloads). */
  publicUrl: string | null;
  gpu?: string;
  vramGb?: number;
  vramProfile?: string;
  busyLane1?: boolean;
  busyLane2?: boolean;
  currentTaskLabel?: string | null;
  lastSeenAt?: string | null;
}

interface RegistrySettings {
  workerId?: string;
  status?: 'online' | 'offline';
  publicUrl?: string | null;
  gpu?: string;
  vramGb?: number;
  vramProfile?: string;
  busyLane1?: boolean;
  busyLane2?: boolean;
  currentTaskLabel?: string | null;
  heartbeatAt?: string | null;
}

function isLocalhostUrl(url: string | undefined): boolean {
  if (!url) return false;
  return /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(url.trim());
}

async function probeDirectHealth(baseUrl: string): Promise<{
  ok: boolean;
  gpu?: string;
  vram_gb?: number;
  vram_profile?: string;
  busy_lane1?: boolean;
  busy_lane2?: boolean;
  current_task_label?: string | null;
} | null> {
  try {
    const res = await fetch(`${baseUrl.replace(/\/$/, '')}/health`, {
      signal: AbortSignal.timeout(1500),
      cache: 'no-store',
    });
    if (!res.ok) return null;
    return (await res.json()) as {
      ok: boolean;
      gpu?: string;
      vram_gb?: number;
      vram_profile?: string;
      busy_lane1?: boolean;
      busy_lane2?: boolean;
      current_task_label?: string | null;
    };
  } catch {
    return null;
  }
}

export async function resolveHomePcWorker(): Promise<ResolvedHomePcWorker> {
  const envUrl = process.env.HOME_PC_WORKER_URL?.trim().replace(/\/$/, '') || '';
  const sb = getSupabaseServerClient();

  let registry: RegistrySettings | null = null;
  if (sb) {
    try {
      const { data } = await sb
        .from('rooms')
        .select('settings, updated_at')
        .eq('code', WORKER_REGISTRY_CODE)
        .maybeSingle();
      if (data && data.settings && typeof data.settings === 'object') {
        registry = data.settings as RegistrySettings;
      }
    } catch {
      // Fall back to env probe below
    }
  }

  if (registry) {
    const hbMs = registry.heartbeatAt ? Date.parse(registry.heartbeatAt) : NaN;
    const ageMs = Number.isFinite(hbMs) ? Math.max(0, Date.now() - hbMs) : Number.POSITIVE_INFINITY;
    const regPublicUrl =
      typeof registry.publicUrl === 'string' && registry.publicUrl.startsWith('https://')
        ? registry.publicUrl.replace(/\/$/, '')
        : null;

    if (registry.status === 'offline' && ageMs <= EXPLICIT_OFFLINE_TTL_MS) {
      return {
        configured: true,
        online: false,
        explicitlyOffline: true,
        tunnelConnected: false,
        url: null,
        publicUrl: null,
        gpu: registry.gpu,
        vramGb: registry.vramGb,
        vramProfile: registry.vramProfile,
        busyLane1: false,
        busyLane2: false,
        currentTaskLabel: null,
        lastSeenAt: registry.heartbeatAt ?? null,
      };
    }

    if (registry.status === 'online' && ageMs <= ONLINE_HEARTBEAT_TTL_MS) {
      // On local dev PC, prefer fast 127.0.0.1 if reachable; on Vercel use the live Cloudflare Tunnel HTTPS URL.
      let serverUrl: string | null = regPublicUrl;
      if (envUrl && isLocalhostUrl(envUrl)) {
        const localAlive = await probeDirectHealth(envUrl);
        if (localAlive?.ok) {
          serverUrl = envUrl;
        }
      } else if (!serverUrl && envUrl) {
        serverUrl = envUrl;
      }

      const publicUrl = regPublicUrl || (envUrl.startsWith('https://') ? envUrl : null);

      return {
        configured: true,
        online: Boolean(serverUrl || regPublicUrl),
        explicitlyOffline: false,
        tunnelConnected: Boolean(publicUrl),
        url: serverUrl,
        publicUrl,
        gpu: registry.gpu,
        vramGb: registry.vramGb,
        vramProfile: registry.vramProfile,
        busyLane1: Boolean(registry.busyLane1),
        busyLane2: Boolean(registry.busyLane2),
        currentTaskLabel: registry.currentTaskLabel ?? null,
        lastSeenAt: registry.heartbeatAt ?? null,
      };
    }
  }

  // Fallback when Supabase registry hasn't been written yet (e.g. fresh local setup)
  if (envUrl) {
    const direct = await probeDirectHealth(envUrl);
    if (direct?.ok) {
      const publicUrl = envUrl.startsWith('https://') ? envUrl : null;
      return {
        configured: true,
        online: true,
        explicitlyOffline: false,
        tunnelConnected: Boolean(publicUrl),
        url: envUrl,
        publicUrl,
        gpu: direct.gpu,
        vramGb: direct.vram_gb,
        vramProfile: direct.vram_profile,
        busyLane1: Boolean(direct.busy_lane1),
        busyLane2: Boolean(direct.busy_lane2),
        currentTaskLabel: direct.current_task_label ?? null,
        lastSeenAt: new Date().toISOString(),
      };
    }
  }

  return {
    configured: Boolean(registry || envUrl),
    online: false,
    explicitlyOffline: false,
    tunnelConnected: false,
    url: null,
    publicUrl: null,
    gpu: registry?.gpu,
    vramGb: registry?.vramGb,
    vramProfile: registry?.vramProfile,
    lastSeenAt: registry?.heartbeatAt ?? null,
  };
}

export function createWorkerUploadTicket(ttlSec = 600): string | null {
  const secret = process.env.WORKER_AUTH_TOKEN?.trim();
  if (!secret) return null;
  const exp = Math.floor(Date.now() / 1000) + ttlSec;
  const sig = crypto
    .createHmac('sha256', secret)
    .update(`bandbox:${exp}`)
    .digest('hex');
  return `${exp}.${sig}`;
}
