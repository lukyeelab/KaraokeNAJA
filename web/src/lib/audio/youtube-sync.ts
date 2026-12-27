export interface YoutubeDriftSyncState {
  playbackStartedAtMs: number;
  lastSeekAtMs: number;
  lastSeekTargetSec: number | null;
  lastObservedTargetSec: number | null;
  lastTargetAdvanceAtMs: number;
  consecutiveSeeks: number;
  lastPostSeekYtTime: number | null;
}

export type YoutubeDriftDecision =
  | { action: 'noop' }
  | { action: 'play' }
  | { action: 'seek'; seekToSec: number };

export function createYoutubeDriftSyncState(nowMs = Date.now()): YoutubeDriftSyncState {
  return {
    playbackStartedAtMs: nowMs,
    lastSeekAtMs: 0,
    lastSeekTargetSec: null,
    lastObservedTargetSec: null,
    lastTargetAdvanceAtMs: nowMs,
    consecutiveSeeks: 0,
    lastPostSeekYtTime: null,
  };
}

export interface YoutubeDriftSyncInput {
  nowMs: number;
  ytTime: number;
  ytPlayerState: number;
  targetSec: number;
  durationSec?: number;
  clockAdvancing: boolean;
  isMobileOrTablet: boolean;
  inHandoffGrace: boolean;
  state: YoutubeDriftSyncState;
}

/**
 * Pure YouTube-to-WebAudio drift sync decision engine.
 * Prevents the 2–3s MV intro seek loop on Tablet/iOS & PC caused by:
 * 1) Seeking when Web Audio AudioContext is suspended/interrupted or clock is stalled,
 * 2) Seeking while YouTube iframe is buffering (state 3), unstarted (-1), or ended (0),
 * 3) Tight drift thresholds fighting YouTube HLS/DASH 2–4s keyframe snapping.
 */
export function evaluateYoutubeDriftSync(input: YoutubeDriftSyncInput): YoutubeDriftDecision {
  const {
    nowMs,
    ytTime,
    ytPlayerState,
    targetSec,
    durationSec = 0,
    clockAdvancing,
    isMobileOrTablet,
    inHandoffGrace,
    state,
  } = input;

  // Track whether master audio clock is genuinely moving forward
  if (
    state.lastObservedTargetSec === null ||
    Math.abs(targetSec - state.lastObservedTargetSec) >= 0.05
  ) {
    state.lastObservedTargetSec = targetSec;
    state.lastTargetAdvanceAtMs = nowMs;
  }

  // 1. NEVER seek when Web Audio clock is suspended/interrupted or stalled
  if (
    !clockAdvancing ||
    (state.lastTargetAdvanceAtMs > 0 && nowMs - state.lastTargetAdvanceAtMs > 1500)
  ) {
    return { action: 'noop' };
  }

  // 2. NEVER seek while YouTube is buffering (3), unstarted (-1), or ended (0)
  if (ytPlayerState === 3 || ytPlayerState === -1 || ytPlayerState === 0) {
    return { action: 'noop' };
  }

  // Resume YouTube if paused (2) or cued (5) without spamming seekTo
  if (ytPlayerState === 2 || ytPlayerState === 5) {
    return { action: 'play' };
  }

  // 3. Enforce cooldown + exponential backoff on repeated seeks
  const baseCooldownMs = isMobileOrTablet ? 5000 : 4000;
  const backoffMult = Math.min(4, Math.pow(2, Math.max(0, state.consecutiveSeeks - 1)));
  const effectiveCooldownMs = baseCooldownMs * backoffMult;
  if (state.lastSeekAtMs > 0 && nowMs - state.lastSeekAtMs < effectiveCooldownMs) {
    return { action: 'noop' };
  }

  // 4. Compute drift threshold (wider during initial startup/handoff settle window)
  const inStartupWindow = nowMs - state.playbackStartedAtMs < 4000;
  const threshold =
    inStartupWindow || inHandoffGrace ? 2.2 : isMobileOrTablet ? 1.8 : 1.25;

  const drift = ytTime - targetSec;
  if (Math.abs(drift) <= threshold) {
    state.consecutiveSeeks = 0;
    state.lastPostSeekYtTime = null;
    return { action: 'noop' };
  }

  // 5. Intro jitter guard: never yank YouTube back to < 0.5s during initial startup
  if (ytTime > 0.5 && targetSec < 0.5 && Math.abs(drift) < 3.5) {
    return { action: 'noop' };
  }

  // 6. Keyframe snap-back loop breaker: if YouTube landed back at the same spot after a seek,
  //    back off instead of hammering seekTo in an infinite 2–3s loop
  if (
    state.consecutiveSeeks >= 1 &&
    state.lastPostSeekYtTime !== null &&
    Math.abs(ytTime - state.lastPostSeekYtTime) < 1.2 &&
    Math.abs(drift) < 6.0
  ) {
    state.consecutiveSeeks += 1;
    state.lastSeekAtMs = nowMs;
    return { action: 'noop' };
  }

  // 7. Compute target seek position with slight forward keyframe lead when catching up
  let seekToSec = targetSec > ytTime ? targetSec + 0.25 : Math.max(0, targetSec);
  if (durationSec > 0) {
    seekToSec = Math.min(Math.max(0, durationSec - 0.2), seekToSec);
  }
  seekToSec = Math.max(0, seekToSec);

  state.lastSeekAtMs = nowMs;
  state.lastSeekTargetSec = seekToSec;
  state.lastPostSeekYtTime = ytTime;
  state.consecutiveSeeks += 1;
  return { action: 'seek', seekToSec };
}
