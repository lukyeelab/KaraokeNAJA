import crypto from 'node:crypto';
import { getSupabaseServerClient } from './data/supabase-client';
import type { WorkerNodeSummary, WorkerRole } from './types';

const WORKER_REGISTRY_CODE = '__WORKER_REGISTRY__';
const WORKER_NODE_PREFIX = '__WORKER_NODE__';
const ONLINE_HEARTBEAT_TTL_MS = 45_000;
const EXPLICIT_OFFLINE_TTL_MS = 24 * 60 * 60 * 1000;

export type WorkerRoutingPurpose = 'general' | 'voice' | 'voice_work' | 'dispatch';

export interface ResolvedWorkerNode {
  workerId: string;
  role: WorkerRole;
  online: boolean;
  explicitlyOffline: boolean;
  tunnelConnected: boolean;
  rvcReady?: boolean;
  voiceCount?: number;
  url: string | null;
  publicUrl: string | null;
  gpu?: string;
  vramGb?: number;
  vramProfile?: string;
  busyLane1: boolean;
  busyLane2: boolean;
  trainingVoiceId?: string | null;
  convertingSongId?: string | null;
  currentTaskLabel?: string | null;
  lastSeenAt?: string | null;
  heartbeatMs: number;
}

export interface ResolvedHomePcWorker {
  configured: boolean;
  online: boolean;
  explicitlyOffline: boolean;
  tunnelConnected: boolean;
  /** URL for Next.js server-side fetch calls (prefers localhost when running on same PC, else Tunnel URL). */
  url: string | null;
  /** Public HTTPS Tunnel URL reachable directly from any browser (used for >4.5MB RVC uploads/downloads). */
  publicUrl: string | null;
  workerId?: string;
  role?: WorkerRole;
  onlineCount: number;
  idleCount: number;
  workers: WorkerNodeSummary[];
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
  role?: string;
  status?: 'online' | 'offline';
  publicUrl?: string | null;
  rvcReady?: boolean;
  voiceCount?: number;
  gpu?: string;
  vramGb?: number;
  vramProfile?: string;
  busyLane1?: boolean;
  busyLane2?: boolean;
  trainingVoiceId?: string | null;
  convertingSongId?: string | null;
  currentTaskLabel?: string | null;
  heartbeatAt?: string | null;
}

function isLocalhostUrl(url: string | undefined): boolean {
  if (!url) return false;
  return /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(url.trim());
}

export function isWorkerNodeBusy(node: Pick<ResolvedWorkerNode, 'busyLane1' | 'busyLane2' | 'trainingVoiceId' | 'convertingSongId'>): boolean {
  return Boolean(node.busyLane1 || node.busyLane2 || node.trainingVoiceId || node.convertingSongId);
}

/**
 * Ranks online nodes for dispatching stem-separation jobs across N PCs (1, 2, 3, 4, 5+):
 * - Idle nodes ONLY (never piles onto a busy PC when another PC is idle or Supabase queue can balance!)
 * - Strongest GPU (highest `vramGb`) first
 * - Tie-breaker: `helper` before `primary` so `primary` stays free for RVC voice cloning
 */
export function rankIdleDispatchWorkers(nodes: ResolvedWorkerNode[]): ResolvedWorkerNode[] {
  return nodes
    .filter((n) => n.online && Boolean(n.url) && !isWorkerNodeBusy(n))
    .sort((a, b) => {
      const vramDiff = (b.vramGb ?? 0) - (a.vramGb ?? 0);
      if (Math.abs(vramDiff) >= 0.5) return vramDiff;
      if (a.role !== b.role) return a.role === 'helper' ? -1 : 1;
      return b.heartbeatMs - a.heartbeatMs;
    });
}

/**
 * Pure multi-worker selector supporting arbitrary N machines (`1 primary + unlimited helpers`).
 */
export function selectBestWorkerNode(
  nodes: ResolvedWorkerNode[],
  purpose: WorkerRoutingPurpose = 'general'
): ResolvedWorkerNode | null {
  const onlineNodes = nodes.filter((n) => n.online);
  if (onlineNodes.length === 0) return null;

  if (purpose === 'dispatch') {
    const idleCandidates = rankIdleDispatchWorkers(onlineNodes);
    return idleCandidates[0] ?? null;
  }

  if (purpose === 'voice' || purpose === 'voice_work') {
    const hasActiveVoiceJob = (n: ResolvedWorkerNode): number =>
      n.trainingVoiceId || n.convertingSongId ? 1 : 0;

    const sorted = [...onlineNodes].sort((a, b) => {
      // Priority 1: Always route voice cloning to an online PC that actually has RVC/Applio installed!
      const aRvc = a.rvcReady === true ? 2 : a.rvcReady === false ? 0 : 1;
      const bRvc = b.rvcReady === true ? 2 : b.rvcReady === false ? 0 : 1;
      if (aRvc !== bRvc) return bRvc - aRvc;

      // Priority 2: Must have a reachable URL
      const aHasUrl = a.url ? 1 : 0;
      const bHasUrl = b.url ? 1 : 0;
      if (aHasUrl !== bHasUrl) return bHasUrl - aHasUrl;

      // Priority 3 (status polling only): stay locked on whichever PC is actively converting/training
      // so the VoiceCloneDialog live progress bar never vanishes when another PC is idle!
      if (purpose === 'voice') {
        const aAct = hasActiveVoiceJob(a);
        const bAct = hasActiveVoiceJob(b);
        if (aAct !== bAct) return bAct - aAct;
      }

      // Priority 4: Prefer idle PCs over busy PCs so 2+ GPUs share RVC & Demucs load automatically
      const aBusy = isWorkerNodeBusy(a) ? 1 : 0;
      const bBusy = isWorkerNodeBusy(b) ? 1 : 0;
      if (aBusy !== bBusy) return aBusy - bBusy;

      // Priority 5: Always prefer Primary PC first (so whichever PC is designated Primary owns RVC)
      if (a.role !== b.role) return a.role === 'primary' ? -1 : 1;

      // Priority 6: Prefer PCs that already have voice models loaded (>0) over an empty fresh node
      const aHasVoices = (a.voiceCount ?? 0) > 0 ? 1 : 0;
      const bHasVoices = (b.voiceCount ?? 0) > 0 ? 1 : 0;
      if (aHasVoices !== bHasVoices) return bHasVoices - aHasVoices;

      // Priority 7: Strongest GPU first among peers/helpers (highest VRAM)
      const vramDiff = (b.vramGb ?? 0) - (a.vramGb ?? 0);
      if (Math.abs(vramDiff) >= 0.5) return vramDiff;

      // Tie-breakers: more voice models -> freshest heartbeat
      const vcDiff = (b.voiceCount ?? 0) - (a.voiceCount ?? 0);
      if (vcDiff !== 0) return vcDiff;
      return b.heartbeatMs - a.heartbeatMs;
    });
    return sorted[0] ?? null;
  }

  // 'general': prefer online primary first, then highest VRAM online helper
  const sorted = [...onlineNodes].sort((a, b) => {
    if (a.role !== b.role) return a.role === 'primary' ? -1 : 1;
    const aHasUrl = a.url ? 1 : 0;
    const bHasUrl = b.url ? 1 : 0;
    if (aHasUrl !== bHasUrl) return bHasUrl - aHasUrl;
    const vramDiff = (b.vramGb ?? 0) - (a.vramGb ?? 0);
    if (Math.abs(vramDiff) >= 0.5) return vramDiff;
    return b.heartbeatMs - a.heartbeatMs;
  });
  return sorted[0] ?? null;
}

function toNodeSummary(node: ResolvedWorkerNode): WorkerNodeSummary {
  return {
    workerId: node.workerId,
    role: node.role,
    online: node.online,
    tunnelConnected: node.tunnelConnected,
    rvcReady: node.rvcReady,
    voiceCount: node.voiceCount,
    gpu: node.gpu,
    vramGb: node.vramGb,
    vramProfile: node.vramProfile,
    busyLane1: node.busyLane1,
    busyLane2: node.busyLane2,
    currentTaskLabel: node.currentTaskLabel ?? null,
    lastSeenAt: node.lastSeenAt ?? null,
  };
}

const RVC_PROBE_CACHE_TTL_MS = 15_000;
const rvcProbeCache = new Map<
  string,
  { rvcReady: boolean; voiceCount: number; checkedAt: number }
>();

async function probeWorkerRvcCapability(
  baseUrl: string
): Promise<{ rvcReady: boolean; voiceCount: number } | null> {
  const key = baseUrl.replace(/\/$/, '');
  const now = Date.now();
  const cached = rvcProbeCache.get(key);
  if (cached && now - cached.checkedAt < RVC_PROBE_CACHE_TTL_MS) {
    return { rvcReady: cached.rvcReady, voiceCount: cached.voiceCount };
  }
  try {
    const headers: Record<string, string> = {};
    if (process.env.WORKER_AUTH_TOKEN) {
      headers.Authorization = `Bearer ${process.env.WORKER_AUTH_TOKEN}`;
    }
    const res = await fetch(`${key}/voices`, {
      headers,
      signal: AbortSignal.timeout(3500),
      cache: 'no-store',
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      rvc?: { ready?: boolean };
      voices?: Array<{ status?: string }>;
    };
    const rvcReady = Boolean(data?.rvc?.ready);
    const voiceCount = Array.isArray(data?.voices)
      ? data.voices.filter((v) => v?.status === 'ready').length
      : 0;
    rvcProbeCache.set(key, { rvcReady, voiceCount, checkedAt: now });
    return { rvcReady, voiceCount };
  } catch {
    return null;
  }
}

async function probeDirectHealth(baseUrl: string): Promise<{
  ok: boolean;
  worker_id?: string;
  worker_role?: string;
  rvc_ready?: boolean;
  gpu?: string;
  vram_gb?: number;
  vram_profile?: string;
  busy_lane1?: boolean;
  busy_lane2?: boolean;
  training_voice_id?: string | null;
  converting_song_id?: string | null;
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
      worker_id?: string;
      worker_role?: string;
      gpu?: string;
      vram_gb?: number;
      vram_profile?: string;
      busy_lane1?: boolean;
      busy_lane2?: boolean;
      training_voice_id?: string | null;
      converting_song_id?: string | null;
      current_task_label?: string | null;
    };
  } catch {
    return null;
  }
}

export async function resolveAllHomePcWorkers(): Promise<{
  configured: boolean;
  explicitlyOffline: boolean;
  nodes: ResolvedWorkerNode[];
}> {
  const envUrl = process.env.HOME_PC_WORKER_URL?.trim().replace(/\/$/, '') || '';
  const sb = getSupabaseServerClient();

  let rawRows: Array<{ code: string; settings: RegistrySettings }> = [];
  if (sb) {
    try {
      const { data } = await sb
        .from('rooms')
        .select('code, settings, updated_at')
        .like('code', '__WORKER_%');
      if (Array.isArray(data)) {
        rawRows = data
          .filter((r) => r && typeof r.code === 'string' && r.settings && typeof r.settings === 'object')
          .map((r) => ({
            code: String(r.code),
            settings: r.settings as RegistrySettings,
          }));
      }
    } catch {
      // Fall back to direct env probe below
    }
  }

  // Prefer per-node rows (`__WORKER_NODE__*`) over legacy `__WORKER_REGISTRY__` when same workerId exists
  const byId = new Map<string, { isPerNode: boolean; node: ResolvedWorkerNode }>();
  const nowMs = Date.now();
  let sawExplicitOffline = false;

  for (const row of rawRows) {
    const isPerNode = row.code.startsWith(WORKER_NODE_PREFIX);
    const isLegacy = row.code === WORKER_REGISTRY_CODE;
    if (!isPerNode && !isLegacy) continue;

    const reg = row.settings;
    const workerId =
      (typeof reg.workerId === 'string' && reg.workerId.trim()) ||
      (isPerNode ? row.code.slice(WORKER_NODE_PREFIX.length) : 'home-pc');
    const role: WorkerRole = String(reg.role || '').toLowerCase() === 'helper' ? 'helper' : 'primary';

    const hbMs = reg.heartbeatAt ? Date.parse(reg.heartbeatAt) : NaN;
    const ageMs = Number.isFinite(hbMs) ? Math.max(0, nowMs - hbMs) : Number.POSITIVE_INFINITY;
    const regPublicUrl =
      typeof reg.publicUrl === 'string' && reg.publicUrl.startsWith('https://')
        ? reg.publicUrl.replace(/\/$/, '')
        : null;

    const explicitlyOffline = reg.status === 'offline' && ageMs <= EXPLICIT_OFFLINE_TTL_MS;
    if (explicitlyOffline) sawExplicitOffline = true;

    const isFreshOnline = reg.status === 'online' && ageMs <= ONLINE_HEARTBEAT_TTL_MS;
    const node: ResolvedWorkerNode = {
      workerId,
      role,
      online: isFreshOnline,
      explicitlyOffline,
      tunnelConnected: Boolean(isFreshOnline && regPublicUrl),
      rvcReady: typeof reg.rvcReady === 'boolean' ? reg.rvcReady : undefined,
      voiceCount: typeof reg.voiceCount === 'number' ? reg.voiceCount : undefined,
      url: isFreshOnline ? regPublicUrl : null,
      publicUrl: isFreshOnline ? regPublicUrl : null,
      gpu: reg.gpu,
      vramGb: typeof reg.vramGb === 'number' ? reg.vramGb : undefined,
      vramProfile: reg.vramProfile,
      busyLane1: isFreshOnline ? Boolean(reg.busyLane1) : false,
      busyLane2: isFreshOnline ? Boolean(reg.busyLane2) : false,
      trainingVoiceId: isFreshOnline ? reg.trainingVoiceId ?? null : null,
      convertingSongId: isFreshOnline ? reg.convertingSongId ?? null : null,
      currentTaskLabel: isFreshOnline ? reg.currentTaskLabel ?? null : null,
      lastSeenAt: reg.heartbeatAt ?? null,
      heartbeatMs: Number.isFinite(hbMs) ? hbMs : 0,
    };

    const existing = byId.get(workerId);
    if (!existing || (isPerNode && !existing.isPerNode) || (isPerNode === existing.isPerNode && node.heartbeatMs > existing.node.heartbeatMs)) {
      byId.set(workerId, { isPerNode, node });
    }
  }

  // On local dev PC, prefer fast 127.0.0.1 for whichever node runs on localhost (or register it if DB empty)
  if (envUrl && isLocalhostUrl(envUrl)) {
    const localAlive = await probeDirectHealth(envUrl);
    if (localAlive?.ok) {
      const localId = localAlive.worker_id || 'home-pc-local';
      const localRole: WorkerRole =
        String(localAlive.worker_role || '').toLowerCase() === 'helper' ? 'helper' : 'primary';
      const existing = byId.get(localId)?.node;
      const mergedLocal: ResolvedWorkerNode = {
        workerId: localId,
        role: localRole,
        online: true,
        explicitlyOffline: false,
        tunnelConnected: Boolean(existing?.publicUrl),
        rvcReady:
          typeof localAlive.rvc_ready === 'boolean'
            ? localAlive.rvc_ready
            : existing?.rvcReady,
        voiceCount: existing?.voiceCount,
        url: envUrl,
        publicUrl: existing?.publicUrl ?? null,
        gpu: localAlive.gpu ?? existing?.gpu,
        vramGb: localAlive.vram_gb ?? existing?.vramGb,
        vramProfile: localAlive.vram_profile ?? existing?.vramProfile,
        busyLane1: Boolean(localAlive.busy_lane1),
        busyLane2: Boolean(localAlive.busy_lane2),
        trainingVoiceId: localAlive.training_voice_id ?? null,
        convertingSongId: localAlive.converting_song_id ?? null,
        currentTaskLabel: localAlive.current_task_label ?? null,
        lastSeenAt: new Date().toISOString(),
        heartbeatMs: nowMs,
      };
      byId.set(localId, { isPerNode: true, node: mergedLocal });
    }
  } else if (envUrl && byId.size === 0) {
    const direct = await probeDirectHealth(envUrl);
    if (direct?.ok) {
      const pubUrl = envUrl.startsWith('https://') ? envUrl : null;
      const id = direct.worker_id || 'home-pc-env';
      const role: WorkerRole =
        String(direct.worker_role || '').toLowerCase() === 'helper' ? 'helper' : 'primary';
      byId.set(id, {
        isPerNode: true,
        node: {
          workerId: id,
          role,
          online: true,
          explicitlyOffline: false,
          tunnelConnected: Boolean(pubUrl),
          rvcReady: typeof direct.rvc_ready === 'boolean' ? direct.rvc_ready : undefined,
          url: envUrl,
          publicUrl: pubUrl,
          gpu: direct.gpu,
          vramGb: direct.vram_gb,
          vramProfile: direct.vram_profile,
          busyLane1: Boolean(direct.busy_lane1),
          busyLane2: Boolean(direct.busy_lane2),
          trainingVoiceId: direct.training_voice_id ?? null,
          convertingSongId: direct.converting_song_id ?? null,
          currentTaskLabel: direct.current_task_label ?? null,
          lastSeenAt: new Date().toISOString(),
          heartbeatMs: nowMs,
        },
      });
    }
  }

  const nodes = Array.from(byId.values())
    .map((entry) => entry.node)
    .sort((a, b) => {
      if (a.online !== b.online) return a.online ? -1 : 1;
      if (a.role !== b.role) return a.role === 'primary' ? -1 : 1;
      return (b.vramGb ?? 0) - (a.vramGb ?? 0);
    });

  return {
    configured: nodes.length > 0 || Boolean(envUrl),
    explicitlyOffline: nodes.every((n) => !n.online) && sawExplicitOffline,
    nodes,
  };
}

export async function resolveHomePcWorker(
  purpose: WorkerRoutingPurpose = 'general'
): Promise<ResolvedHomePcWorker> {
  const { configured, explicitlyOffline, nodes } = await resolveAllHomePcWorkers();
  let onlineNodes = nodes.filter((n) => n.online);

  // For RVC voice cloning: probe any unverified online PC in parallel (cached 15s)
  // so faster GPUs (e.g. RTX 3060) with RVC installed are ALWAYS discovered even if heartbeat lacked `rvcReady`.
  if (
    (purpose === 'voice' || purpose === 'voice_work') &&
    onlineNodes.length > 0 &&
    onlineNodes.some((n) => Boolean(n.url) && n.rvcReady === undefined)
  ) {
    onlineNodes = await Promise.all(
      onlineNodes.map(async (node) => {
        if (!node.url || node.rvcReady !== undefined) return node;
        const probed = await probeWorkerRvcCapability(node.url);
        if (!probed) return node;
        return {
          ...node,
          rvcReady: probed.rvcReady,
          voiceCount: probed.voiceCount,
        };
      })
    );
  }

  const idleNodes = onlineNodes.filter((n) => !isWorkerNodeBusy(n));
  const selected =
    selectBestWorkerNode(onlineNodes, purpose) ??
    (purpose === 'dispatch' ? selectBestWorkerNode(onlineNodes, 'general') : null);
  const summaries = onlineNodes.map(toNodeSummary);

  if (selected) {
    return {
      configured: true,
      online: true,
      explicitlyOffline: false,
      tunnelConnected: selected.tunnelConnected || onlineNodes.some((n) => n.tunnelConnected),
      url: selected.url,
      publicUrl: selected.publicUrl,
      workerId: selected.workerId,
      role: selected.role,
      onlineCount: onlineNodes.length,
      idleCount: idleNodes.length,
      workers: summaries,
      gpu: selected.gpu,
      vramGb: selected.vramGb,
      vramProfile: selected.vramProfile,
      busyLane1: selected.busyLane1,
      busyLane2: selected.busyLane2,
      currentTaskLabel: selected.currentTaskLabel ?? null,
      lastSeenAt: selected.lastSeenAt ?? null,
    };
  }

  const fallbackMeta = nodes[0];
  return {
    configured,
    online: false,
    explicitlyOffline,
    tunnelConnected: false,
    url: null,
    publicUrl: null,
    workerId: fallbackMeta?.workerId,
    role: fallbackMeta?.role,
    onlineCount: 0,
    idleCount: 0,
    workers: [],
    gpu: fallbackMeta?.gpu,
    vramGb: fallbackMeta?.vramGb,
    vramProfile: fallbackMeta?.vramProfile,
    busyLane1: false,
    busyLane2: false,
    currentTaskLabel: null,
    lastSeenAt: fallbackMeta?.lastSeenAt ?? null,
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
