import type { StemMeterSnapshot, StemMixerEngine } from './stem-mixer-engine';

export interface PlaybackClockSnapshot {
  currentTimeSec: number;
  durationSec: number;
  isPlaying: boolean;
  clockAdvancing: boolean;
  meters: StemMeterSnapshot;
}

export interface PlaybackClockStore {
  getSnapshot(): PlaybackClockSnapshot;
  bindEngine(engine: StemMixerEngine | null): void;
  syncFromEngine(): void;
  setExternalClock(timeSec: number, durationSec: number, isPlaying: boolean): void;
  setTime(timeSec: number): void;
  subscribeFrame(cb: (timeSec: number, durationSec: number, isPlaying: boolean) => void): () => void;
  subscribeSecond(cb: (wholeSec: number, durationSec: number, isPlaying: boolean) => void): () => void;
  subscribeMeters(cb: (meters: StemMeterSnapshot) => void): () => void;
  dispose(): void;
}

const MIN_FRAME_INTERVAL_MS = 32; // ~30fps throttle for tablet CPU/battery efficiency

function createZeroMeters(): StemMeterSnapshot {
  return {
    vocals: 0,
    backing_vocals: 0,
    ai_vocals: 0,
    guitar: 0,
    drums: 0,
    others: 0,
  };
}

function hasNonZeroMeters(m: StemMeterSnapshot): boolean {
  return (
    m.vocals !== 0 ||
    m.backing_vocals !== 0 ||
    m.ai_vocals !== 0 ||
    m.guitar !== 0 ||
    m.drums !== 0 ||
    m.others !== 0
  );
}

function sanitizeTime(value: number): number {
  return Number.isFinite(value) ? Math.max(0, value) : 0;
}

export function createPlaybackClockStore(): PlaybackClockStore {
  let boundEngine: StemMixerEngine | null = null;
  let externalDriven = false;
  let disposed = false;

  const snapshot: PlaybackClockSnapshot = {
    currentTimeSec: 0,
    durationSec: 0,
    isPlaying: false,
    clockAdvancing: false,
    meters: createZeroMeters(),
  };

  let lastWholeSec = 0;
  let lastWholeDur = 0;
  let lastSecPlaying = false;

  let rafId: number | null = null;
  let lastTickMs = 0;

  const frameListeners = new Set<(timeSec: number, durationSec: number, isPlaying: boolean) => void>();
  const secondListeners = new Set<(wholeSec: number, durationSec: number, isPlaying: boolean) => void>();
  const meterListeners = new Set<(meters: StemMeterSnapshot) => void>();

  function hasSubscribers(): boolean {
    return frameListeners.size > 0 || secondListeners.size > 0 || meterListeners.size > 0;
  }

  function emitFrame(timeSec: number, durationSec: number, isPlaying: boolean): void {
    if (frameListeners.size === 0) return;
    frameListeners.forEach((cb) => {
      cb(timeSec, durationSec, isPlaying);
    });
  }

  function emitSecondIfChanged(timeSec: number, durationSec: number, isPlaying: boolean): void {
    const wholeSec = Math.floor(timeSec);
    const wholeDur = Math.floor(durationSec);
    if (wholeSec === lastWholeSec && wholeDur === lastWholeDur && isPlaying === lastSecPlaying) {
      return;
    }
    lastWholeSec = wholeSec;
    lastWholeDur = wholeDur;
    lastSecPlaying = isPlaying;
    if (secondListeners.size === 0) return;
    secondListeners.forEach((cb) => {
      cb(wholeSec, durationSec, isPlaying);
    });
  }

  function emitMeters(meters: StemMeterSnapshot): void {
    if (meterListeners.size === 0) return;
    meterListeners.forEach((cb) => {
      cb(meters);
    });
  }

  function stopLoop(): void {
    if (rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafId);
    }
    rafId = null;
    lastTickMs = 0;
  }

  function shouldRunLoop(): boolean {
    return Boolean(
      !disposed &&
        !externalDriven &&
        boundEngine &&
        boundEngine.isPlayingNow() &&
        hasSubscribers()
    );
  }

  function tick(nowMs: number): void {
    rafId = null;
    if (disposed || externalDriven || !boundEngine) {
      return;
    }

    const playingNow = boundEngine.isPlayingNow();
    if (!playingNow) {
      // Engine transitioned to paused/stopped: emit final paused snapshot & stop rAF
      const t = sanitizeTime(boundEngine.getCurrentTime());
      const d = sanitizeTime(boundEngine.getDurationSec());
      snapshot.currentTimeSec = t;
      snapshot.durationSec = d;
      snapshot.isPlaying = false;
      snapshot.clockAdvancing = false;
      emitFrame(t, d, false);
      emitSecondIfChanged(t, d, false);
      if (hasNonZeroMeters(snapshot.meters)) {
        snapshot.meters = createZeroMeters();
        emitMeters(snapshot.meters);
      }
      return;
    }

    if (!hasSubscribers()) {
      return;
    }

    if (lastTickMs === 0 || nowMs - lastTickMs >= MIN_FRAME_INTERVAL_MS) {
      lastTickMs = nowMs;
      const t = sanitizeTime(boundEngine.getCurrentTime());
      const d = sanitizeTime(boundEngine.getDurationSec());
      snapshot.currentTimeSec = t;
      snapshot.durationSec = d;
      snapshot.isPlaying = true;
      snapshot.clockAdvancing =
        typeof boundEngine.isClockAdvancing === 'function'
          ? boundEngine.isClockAdvancing()
          : true;

      emitFrame(t, d, true);
      emitSecondIfChanged(t, d, true);

      if (meterListeners.size > 0) {
        snapshot.meters = boundEngine.getMeterLevels();
        emitMeters(snapshot.meters);
      }
    }

    if (shouldRunLoop() && typeof requestAnimationFrame === 'function') {
      rafId = requestAnimationFrame(tick);
    }
  }

  function ensureLoop(): void {
    if (!shouldRunLoop()) {
      stopLoop();
      return;
    }
    if (rafId === null && typeof requestAnimationFrame === 'function') {
      rafId = requestAnimationFrame(tick);
    }
  }

  function syncFromEngine(): void {
    if (disposed) return;
    if (!boundEngine) {
      stopLoop();
      return;
    }

    externalDriven = false;
    const t = sanitizeTime(boundEngine.getCurrentTime());
    const d = sanitizeTime(boundEngine.getDurationSec());
    const p = boundEngine.isPlayingNow();
    const advancing =
      p &&
      (typeof boundEngine.isClockAdvancing === 'function'
        ? boundEngine.isClockAdvancing()
        : true);

    snapshot.currentTimeSec = t;
    snapshot.durationSec = d;
    snapshot.isPlaying = p;
    snapshot.clockAdvancing = advancing;

    emitFrame(t, d, p);
    emitSecondIfChanged(t, d, p);

    if (meterListeners.size > 0) {
      snapshot.meters = p ? boundEngine.getMeterLevels() : createZeroMeters();
      emitMeters(snapshot.meters);
    } else if (!p && hasNonZeroMeters(snapshot.meters)) {
      snapshot.meters = createZeroMeters();
    }

    lastTickMs = 0;
    ensureLoop();
  }

  return {
    getSnapshot(): PlaybackClockSnapshot {
      // Always pull live engine clock while StemMixerEngine is actively playing so
      // getSnapshot() can NEVER return a stale/frozen timestamp even across handoff races.
      if (!disposed && boundEngine && boundEngine.isPlayingNow()) {
        snapshot.currentTimeSec = sanitizeTime(boundEngine.getCurrentTime());
        snapshot.durationSec = sanitizeTime(boundEngine.getDurationSec());
        snapshot.isPlaying = true;
        snapshot.clockAdvancing =
          typeof boundEngine.isClockAdvancing === 'function'
            ? boundEngine.isClockAdvancing()
            : true;
        if (externalDriven) {
          externalDriven = false;
          ensureLoop();
        }
      }
      return {
        currentTimeSec: snapshot.currentTimeSec,
        durationSec: snapshot.durationSec,
        isPlaying: snapshot.isPlaying,
        clockAdvancing: snapshot.clockAdvancing,
        meters: { ...snapshot.meters },
      };
    },

    bindEngine(engine: StemMixerEngine | null): void {
      boundEngine = engine;
      externalDriven = false;
      if (engine) {
        syncFromEngine();
      } else {
        stopLoop();
      }
    },

    syncFromEngine,

    setExternalClock(timeSec: number, durationSec: number, isPlaying: boolean): void {
      if (disposed) return;
      // NEVER allow a late YouTube poll / onStateChange tick to hijack the clock
      // once StemMixerEngine has already taken over playback!
      if (boundEngine && boundEngine.isPlayingNow()) {
        if (externalDriven) {
          syncFromEngine();
        }
        return;
      }
      externalDriven = true;
      stopLoop();

      const t = sanitizeTime(timeSec);
      const d = sanitizeTime(durationSec);
      snapshot.currentTimeSec = t;
      snapshot.durationSec = d;
      snapshot.isPlaying = isPlaying;
      snapshot.clockAdvancing = isPlaying;

      emitFrame(t, d, isPlaying);
      emitSecondIfChanged(t, d, isPlaying);

      if (meterListeners.size > 0) {
        if (hasNonZeroMeters(snapshot.meters)) {
          snapshot.meters = createZeroMeters();
          emitMeters(snapshot.meters);
        }
      } else if (hasNonZeroMeters(snapshot.meters)) {
        snapshot.meters = createZeroMeters();
      }
    },

    setTime(timeSec: number): void {
      if (disposed) return;
      const t = sanitizeTime(timeSec);
      snapshot.currentTimeSec = t;
      emitFrame(t, snapshot.durationSec, snapshot.isPlaying);
      emitSecondIfChanged(t, snapshot.durationSec, snapshot.isPlaying);
    },

    subscribeFrame(cb: (timeSec: number, durationSec: number, isPlaying: boolean) => void): () => void {
      if (disposed) return () => {};
      frameListeners.add(cb);
      ensureLoop();
      return () => {
        frameListeners.delete(cb);
        if (!hasSubscribers()) {
          stopLoop();
        }
      };
    },

    subscribeSecond(cb: (wholeSec: number, durationSec: number, isPlaying: boolean) => void): () => void {
      if (disposed) return () => {};
      secondListeners.add(cb);
      ensureLoop();
      return () => {
        secondListeners.delete(cb);
        if (!hasSubscribers()) {
          stopLoop();
        }
      };
    },

    subscribeMeters(cb: (meters: StemMeterSnapshot) => void): () => void {
      if (disposed) return () => {};
      meterListeners.add(cb);
      ensureLoop();
      return () => {
        meterListeners.delete(cb);
        if (!hasSubscribers()) {
          stopLoop();
        }
      };
    },

    dispose(): void {
      disposed = true;
      stopLoop();
      frameListeners.clear();
      secondListeners.clear();
      meterListeners.clear();
      boundEngine = null;
    },
  };
}
