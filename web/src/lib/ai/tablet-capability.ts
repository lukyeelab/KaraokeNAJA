export interface TabletCapabilityReport {
  supported: boolean;
  isIosWebKit: boolean;
  hasWebGpu: boolean;
  hasWebNn: boolean;
  deviceMemoryGb: number | null;
  maxStorageBufferMb: number | null;
  reason: string;
}

/**
 * Tier-1 Capability Pre-check for Tablet/Device Local AI Processing.
 * Deliberately blocks iOS/iPadOS WebKit and low-memory tabs BEFORE loading heavy ONNX models
 * so the Host Karaoke Stage NEVER suffers an Out-of-Memory tab crash mid-song.
 */
export async function detectTabletWebGpuCapability(): Promise<TabletCapabilityReport> {
  if (typeof navigator === 'undefined') {
    return {
      supported: false,
      isIosWebKit: false,
      hasWebGpu: false,
      hasWebNn: false,
      deviceMemoryGb: null,
      maxStorageBufferMb: null,
      reason: 'Server environment — skip Tier 1',
    };
  }

  const ua = navigator.userAgent || '';
  const isIos =
    /iPad|iPhone|iPod/.test(ua) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const hasWebNn = 'ml' in navigator;
  const deviceMemoryGb =
    'deviceMemory' in navigator && typeof (navigator as { deviceMemory?: number }).deviceMemory === 'number'
      ? (navigator as { deviceMemory: number }).deviceMemory
      : null;

  if (isIos) {
    return {
      supported: false,
      isIosWebKit: true,
      hasWebGpu: 'gpu' in navigator,
      hasWebNn,
      deviceMemoryGb,
      maxStorageBufferMb: null,
      reason:
        'ตรวจพบ iPadOS/iOS (WebKit จำกัด RAM ~1.5–2GB ต่อแท็บ) — ข้ามไปใช้ Tier 2 (คอม 6GB) / Tier 3 (Modal GPU) อัตโนมัติเพื่อกันแท็บเด้งขณะร้อง',
    };
  }

  const gpu = (navigator as Navigator & {
    gpu?: {
      requestAdapter: () => Promise<{
        limits?: { maxStorageBufferBindingSize?: number };
      } | null>;
    };
  }).gpu;

  if (!gpu) {
    return {
      supported: false,
      isIosWebKit: false,
      hasWebGpu: false,
      hasWebNn,
      deviceMemoryGb,
      maxStorageBufferMb: null,
      reason: 'เบราว์เซอร์ไม่รองรับ WebGPU — ส่งต่อไปยัง Tier 2 (คอม 6GB) / Tier 3 (Modal GPU)',
    };
  }

  try {
    const adapter = await gpu.requestAdapter();
    if (!adapter) {
      return {
        supported: false,
        isIosWebKit: false,
        hasWebGpu: false,
        hasWebNn,
        deviceMemoryGb,
        maxStorageBufferMb: null,
        reason: 'ไม่พบ GPU Adapter ในเบราว์เซอร์ — ใช้ Tier 2/3 แทน',
      };
    }

    const maxBytes = adapter.limits?.maxStorageBufferBindingSize ?? 0;
    const maxStorageBufferMb = Math.round(maxBytes / (1024 * 1024));

    if (deviceMemoryGb !== null && deviceMemoryGb < 6) {
      return {
        supported: false,
        isIosWebKit: false,
        hasWebGpu: true,
        hasWebNn,
        deviceMemoryGb,
        maxStorageBufferMb,
        reason: `RAM เครื่องรายงาน ${deviceMemoryGb}GB (แนะนำ ≥ 6GB) — ข้ามไป Tier 2/3 เพื่อความลื่นไหล`,
      };
    }

    if (maxStorageBufferMb > 0 && maxStorageBufferMb < 128) {
      return {
        supported: false,
        isIosWebKit: false,
        hasWebGpu: true,
        hasWebNn,
        deviceMemoryGb,
        maxStorageBufferMb,
        reason: `WebGPU buffer limit (${maxStorageBufferMb}MB) ต่ำกว่า 128MB — ข้ามไป Tier 2/3`,
      };
    }

    return {
      supported: true,
      isIosWebKit: false,
      hasWebGpu: true,
      hasWebNn,
      deviceMemoryGb,
      maxStorageBufferMb,
      reason: `พร้อมรองรับ Tier 1 WebGPU (Buffer สูงสุด ${maxStorageBufferMb || '≥128'}MB${hasWebNn ? ' + WebNN' : ''})`,
    };
  } catch {
    return {
      supported: false,
      isIosWebKit: false,
      hasWebGpu: false,
      hasWebNn,
      deviceMemoryGb,
      maxStorageBufferMb: null,
      reason: 'ตรวจสอบ WebGPU ไม่สำเร็จ — ใช้ Tier 2 (คอม 6GB) / Tier 3 (Modal GPU)',
    };
  }
}

export interface DeviceAudioProfile {
  isMobileOrTablet: boolean;
  isIosWebKit: boolean;
  lowMemory: boolean;
  allowRamPredecode: boolean;
  maxPrefetchSongs: number;
  decodeSequential: boolean;
  preferCheaperStretch: boolean;
}

/**
 * Synchronous, SSR-safe device audio/memory profile used to keep mobile & tablet
 * browsers within safe RAM/CPU budgets (sequential FLAC decode, cheaper stretch preset,
 * disabled background RAM pre-decode, conservative prefetch count).
 */
export function detectDeviceAudioProfile(): DeviceAudioProfile {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    return {
      isMobileOrTablet: false,
      isIosWebKit: false,
      lowMemory: false,
      allowRamPredecode: true,
      maxPrefetchSongs: 2,
      decodeSequential: false,
      preferCheaperStretch: false,
    };
  }

  const ua = navigator.userAgent || '';
  const maxTouchPoints = navigator.maxTouchPoints ?? 0;
  const isIosWebKit =
    /iPad|iPhone|iPod/i.test(ua) ||
    (navigator.platform === 'MacIntel' && maxTouchPoints > 1);

  const coarsePointer =
    typeof window.matchMedia === 'function'
      ? window.matchMedia('(pointer: coarse)').matches
      : false;

  const isMobileOrTablet =
    isIosWebKit ||
    /Android|Mobile|Tablet|Silk/i.test(ua) ||
    (maxTouchPoints > 1 && coarsePointer);

  const deviceMemoryGb = (navigator as { deviceMemory?: number }).deviceMemory;
  const lowMemory =
    isIosWebKit ||
    (typeof deviceMemoryGb === 'number' && deviceMemoryGb <= 4) ||
    isMobileOrTablet;

  return {
    isMobileOrTablet,
    isIosWebKit,
    lowMemory,
    allowRamPredecode: !lowMemory && !isMobileOrTablet,
    maxPrefetchSongs: lowMemory || isMobileOrTablet ? 1 : 2,
    decodeSequential: lowMemory || isMobileOrTablet,
    preferCheaperStretch: lowMemory || isMobileOrTablet,
  };
}
