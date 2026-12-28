import type { StretchNode } from 'signalsmith-stretch';
import {
  MIXER_CHANNELS,
  STEM_NAMES,
  type MixerChannelName,
  type MixerFlags,
  type MixerLevels,
  type StemName,
} from '../types';

export interface StemMeterSnapshot {
  vocals: number;
  backing_vocals: number;
  ai_vocals: number;
  guitar: number;
  drums: number;
  others: number;
}

export type DecodableStemBlobs = Record<StemName, Blob> & { backing_vocals?: Blob };
export type DecodedStemBuffers = Record<StemName, AudioBuffer> & { backing_vocals?: AudioBuffer };

export interface MixerEngineState {
  loaded: boolean;
  hasBackingVocalLoaded: boolean;
  hasAiVocalLoaded: boolean;
  engineBackend: 'signalsmith-stretch' | 'web-audio-native' | 'web-audio-fallback' | 'idle';
  audioContextState: AudioContextState | 'uninitialized';
  isPlaying: boolean;
  durationSec: number;
  currentTimeSec: number;
  levels: MixerLevels;
  muted: MixerFlags;
  solo: MixerFlags;
  masterVolume: number; // 0..100
  pitchSemitones: number; // -6..+6
  tempoRate: number; // 0.75..1.25
  lockDrumsPitch: boolean;
}

type RoutingMode = 'native-bypass' | 'stretch-shared' | 'stretch-drums-delay' | 'stretch-dual';

/**
 * Browser-only 4+1 Channel JBL BandBox Trio Web Audio Engine.
 * - Independent GainNode (0..100%) + Mute/Solo + live RMS AnalyserNode per channel:
 *   `vocals` (original artist), `ai_vocals` (RVC cloned voice), `guitar`, `drums`, `others`
 * - Native-first zero-WASM graph at default pitch=0, tempo=1.0 (`web-audio-native`)
 * - Lazily pooled live-input SignalsmithStretch AudioWorklet/WASM (max 2 nodes, zero addBuffers duplication)
 *   engaged only when pitch != 0 or tempo != 1.0, with exact latency compensation & drum phase alignment
 * - Master headroom (0.85) + protective DynamicsCompressor limiter to eliminate digital clipping/crackling
 * - Serialized async lifecycle mutations to prevent React effect races and zombie AudioWorklet leaks
 */
export class StemMixerEngine {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private masterLimiter: DynamicsCompressorNode | null = null;
  private masterHeadroom: GainNode | null = null;
  private melodicBus: GainNode | null = null;
  private drumsBus: GainNode | null = null;
  private drumsDelay: DelayNode | null = null;

  private stemGains: Partial<Record<MixerChannelName, GainNode>> = {};
  private stemAnalysers: Partial<Record<MixerChannelName, AnalyserNode>> = {};
  private analyserScratch = new Float32Array(256);

  private activeSources: Partial<Record<MixerChannelName, AudioBufferSourceNode>> = {};
  private buffers: Partial<Record<MixerChannelName, AudioBuffer>> = {};

  // Lazily created, pooled live-input stretch nodes (at most 2 across entire session)
  private melodicStretch: StretchNode | null = null;
  private drumsStretch: StretchNode | null = null;
  private melodicStretchCheaper: boolean | null = null;
  private drumsStretchCheaper: boolean | null = null;
  private melodicStretchLatencySec = 0;
  private activeLatencySec = 0;
  private stretchUnavailable = false;
  private preferCheaperStretch = false;
  private routingMode: RoutingMode = 'native-bypass';

  private backend: MixerEngineState['engineBackend'] = 'idle';
  private durationSec = 0;
  private isPlaying = false;
  private anchorInputSec = 0;
  private anchorCtxTime = 0;

  private levels: MixerLevels = {
    vocals: 100,
    backing_vocals: 100,
    ai_vocals: 0,
    guitar: 100,
    drums: 100,
    others: 100,
  };
  private muted: MixerFlags = {
    vocals: false,
    backing_vocals: false,
    ai_vocals: false,
    guitar: false,
    drums: false,
    others: false,
  };
  private solo: MixerFlags = {
    vocals: false,
    backing_vocals: false,
    ai_vocals: false,
    guitar: false,
    drums: false,
    others: false,
  };
  private masterVolume = 90;
  private pitchSemitones = 0;
  private tempoRate = 1.0;
  private lockDrumsPitch = true;

  private opChain: Promise<unknown> = Promise.resolve();
  private loadGeneration = 0;
  private disposed = false;

  private onEndedCallback: (() => void) | null = null;
  private onAudioInterruptedCallback: ((interrupted: boolean) => void) | null = null;
  private interruptCheckTimer: ReturnType<typeof setTimeout> | null = null;
  private endedWatcherTimer: ReturnType<typeof setInterval> | null = null;
  private needsGestureResume = false;
  private gestureResumeHandler: (() => void) | null = null;

  getAudioContext(): AudioContext {
    if (!this.ctx) {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      try {
        this.ctx = new AudioCtx({ latencyHint: 'playback' });
      } catch {
        this.ctx = new AudioCtx();
      }

      const ctx = this.ctx;
      ctx.onstatechange = () => {
        if (!this.ctx || this.disposed) return;
        const state = this.ctx.state as string; // 'interrupted' occurs on iOS Safari
        if ((state === 'interrupted' || state === 'suspended') && this.isPlaying) {
          this.needsGestureResume = true;
          void this.ctx
            .resume()
            .then(() => {
              if (this.ctx?.state === 'running') {
                this.needsGestureResume = false;
                if (this.interruptCheckTimer) {
                  clearTimeout(this.interruptCheckTimer);
                  this.interruptCheckTimer = null;
                }
                this.onAudioInterruptedCallback?.(false);
              }
            })
            .catch(() => {});
          if (this.interruptCheckTimer) {
            clearTimeout(this.interruptCheckTimer);
          }
          this.interruptCheckTimer = setTimeout(() => {
            this.interruptCheckTimer = null;
            if (!this.disposed && this.isPlaying && this.ctx && this.ctx.state !== 'running') {
              this.onAudioInterruptedCallback?.(true);
            }
          }, 350);
        } else if (state === 'running') {
          if (this.interruptCheckTimer) {
            clearTimeout(this.interruptCheckTimer);
            this.interruptCheckTimer = null;
          }
          this.needsGestureResume = false;
          this.onAudioInterruptedCallback?.(false);
        }
      };

      this.attachGestureRecovery();

      // Master safety chain:
      // stemGain -> stemAnalyser -> melodicBus / drumsBus -> [bypass | StretchNode] ->
      // masterHeadroom (0.85) -> masterLimiter (-3dB) -> masterGain -> destination
      this.masterGain = ctx.createGain();
      this.masterGain.gain.value = this.masterVolume / 100;
      this.masterGain.connect(ctx.destination);

      this.masterLimiter = ctx.createDynamicsCompressor();
      this.masterLimiter.threshold.value = -3;
      this.masterLimiter.knee.value = 6;
      this.masterLimiter.ratio.value = 12;
      this.masterLimiter.attack.value = 0.003;
      this.masterLimiter.release.value = 0.12;
      this.masterLimiter.connect(this.masterGain);

      this.masterHeadroom = ctx.createGain();
      this.masterHeadroom.gain.value = 0.85;
      this.masterHeadroom.connect(this.masterLimiter);

      this.melodicBus = ctx.createGain();
      this.melodicBus.channelCount = 2;
      this.melodicBus.channelCountMode = 'explicit';
      this.melodicBus.channelInterpretation = 'speakers';

      this.drumsBus = ctx.createGain();
      this.drumsBus.channelCount = 2;
      this.drumsBus.channelCountMode = 'explicit';
      this.drumsBus.channelInterpretation = 'speakers';

      this.drumsDelay = ctx.createDelay(1.0);
      this.drumsDelay.delayTime.value = 0;

      this.melodicBus.connect(this.masterHeadroom);
      this.drumsBus.connect(this.masterHeadroom);
      this.routingMode = 'native-bypass';
      this.activeLatencySec = 0;

      for (const ch of MIXER_CHANNELS) {
        const gain = ctx.createGain();
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 256;
        analyser.smoothingTimeConstant = 0.72;
        gain.connect(analyser);
        analyser.connect(ch === 'drums' ? this.drumsBus : this.melodicBus);
        this.stemGains[ch] = gain;
        this.stemAnalysers[ch] = analyser;
      }

      this.applyGains();
    }
    return this.ctx;
  }

  onEnded(cb: () => void): void {
    this.onEndedCallback = cb;
  }

  onAudioInterrupted(cb: ((interrupted: boolean) => void) | null): void {
    this.onAudioInterruptedCallback = cb;
  }

  setPreferCheaperStretch(prefer: boolean): void {
    if (this.preferCheaperStretch === prefer) return;
    this.preferCheaperStretch = prefer;
    if (this.melodicStretch || this.drumsStretch) {
      void this.enqueueOp(async () => {
        if (this.disposed) return;
        await this.reconfigurePooledStretchNodes();
        if (this.backend === 'signalsmith-stretch') {
          await this.applyAudioRouting();
        }
      });
    }
  }

  /**
   * Decodes 4 stem blobs into Web Audio AudioBuffers using the active AudioContext
   * WITHOUT touching currently playing nodes or buffers (safe for background RAM pre-decode).
   */
  async decodeBlobsToBuffers(
    blobs: DecodableStemBlobs,
    opts?: { sequential?: boolean }
  ): Promise<DecodedStemBuffers> {
    const ctx = this.getAudioContext();
    const keys: Array<StemName | 'backing_vocals'> = blobs.backing_vocals
      ? [...STEM_NAMES, 'backing_vocals']
      : [...STEM_NAMES];

    if (opts?.sequential) {
      const out = {} as DecodedStemBuffers;
      for (let i = 0; i < keys.length; i++) {
        const stem = keys[i];
        const blob = blobs[stem];
        if (!blob) continue;
        out[stem] = await this.decodeBlobToBuffer(ctx, blob);
        if (i < keys.length - 1) {
          await new Promise<void>((r) => setTimeout(r, 0));
        }
      }
      return out;
    }

    const decodedEntries = await Promise.all(
      keys.map(async (stem) => {
        const blob = blobs[stem];
        if (!blob) return null;
        const decoded = await this.decodeBlobToBuffer(ctx, blob);
        return [stem, decoded] as const;
      })
    );
    return Object.fromEntries(
      decodedEntries.filter((e): e is readonly [StemName | 'backing_vocals', AudioBuffer] => e !== null)
    ) as DecodedStemBuffers;
  }

  loadBuffers(stems: DecodedStemBuffers): Promise<MixerEngineState> {
    const gen = ++this.loadGeneration;
    return this.enqueueOp(() => this.loadBuffersInternal(stems, gen));
  }

  loadBlobs(
    blobs: DecodableStemBlobs,
    opts?: { sequential?: boolean }
  ): Promise<MixerEngineState> {
    const gen = ++this.loadGeneration;
    return this.enqueueOp(async () => {
      if (this.disposed || gen !== this.loadGeneration) {
        return this.getState();
      }
      const ctx = this.getAudioContext();
      const keys: Array<StemName | 'backing_vocals'> = blobs.backing_vocals
        ? [...STEM_NAMES, 'backing_vocals']
        : [...STEM_NAMES];
      let map: DecodedStemBuffers;
      if (opts?.sequential) {
        const out = {} as DecodedStemBuffers;
        for (let i = 0; i < keys.length; i++) {
          if (this.disposed || gen !== this.loadGeneration) {
            return this.getState();
          }
          const stem = keys[i];
          const blob = blobs[stem];
          if (!blob) continue;
          out[stem] = await this.decodeBlobToBuffer(ctx, blob);
          if (i < keys.length - 1) {
            await new Promise<void>((r) => setTimeout(r, 0));
          }
        }
        map = out;
      } else {
        const decodedEntries = await Promise.all(
          keys.map(async (stem) => {
            const blob = blobs[stem];
            if (!blob) return null;
            const decoded = await this.decodeBlobToBuffer(ctx, blob);
            return [stem, decoded] as const;
          })
        );
        map = Object.fromEntries(
          decodedEntries.filter((e): e is readonly [StemName | 'backing_vocals', AudioBuffer] => e !== null)
        ) as DecodedStemBuffers;
      }

      if (this.disposed || gen !== this.loadGeneration) {
        return this.getState();
      }
      return this.loadBuffersInternal(map, gen);
    });
  }

  /**
   * Loads an RVC cloned voice track onto the independent 5th channel (`ai_vocals`)
   * without touching the original artist `vocals` channel — enabling simultaneous Duet
   * or instant solo switching with sample-accurate phase alignment.
   */
  setAiVocalBlob(blob: Blob): Promise<MixerEngineState> {
    const gen = this.loadGeneration;
    return this.enqueueOp(async () => {
      if (this.disposed || gen !== this.loadGeneration) {
        return this.getState();
      }
      const ctx = this.getAudioContext();
      const decoded = await this.decodeBlobToBuffer(ctx, blob);
      if (this.disposed || gen !== this.loadGeneration) {
        return this.getState();
      }

      this.buffers.ai_vocals = decoded;
      this.durationSec = Math.max(this.durationSec, decoded.duration);

      if (this.isPlaying && this.backend !== 'idle') {
        const resumePos = this.getRawSourceTime();
        const startAt = ctx.currentTime + 0.02;
        this.anchorInputSec = resumePos;
        this.anchorCtxTime = startAt;
        this.stopActiveSources();
        this.startActiveSources(startAt, resumePos);
      }

      if (this.levels.ai_vocals === 0) {
        this.levels.ai_vocals = 100;
      }
      this.muted.ai_vocals = false;
      this.applyGains();
      return this.getState();
    });
  }

  /**
   * Hot-loads a newly separated `backing_vocals` (chorus/harmony) track onto the dedicated
   * BACKING channel while playing — used when an older 4-stem song auto-upgrades to 5-stem.
   */
  setBackingVocalBlob(blob: Blob): Promise<MixerEngineState> {
    const gen = this.loadGeneration;
    return this.enqueueOp(async () => {
      if (this.disposed || gen !== this.loadGeneration) {
        return this.getState();
      }
      const ctx = this.getAudioContext();
      const decoded = await this.decodeBlobToBuffer(ctx, blob);
      if (this.disposed || gen !== this.loadGeneration) {
        return this.getState();
      }

      this.buffers.backing_vocals = decoded;
      this.durationSec = Math.max(this.durationSec, decoded.duration);

      if (this.isPlaying && this.backend !== 'idle') {
        const resumePos = this.getRawSourceTime();
        const startAt = ctx.currentTime + 0.02;
        this.anchorInputSec = resumePos;
        this.anchorCtxTime = startAt;
        this.stopActiveSources();
        this.startActiveSources(startAt, resumePos);
      }

      if (this.levels.backing_vocals === 0) {
        this.levels.backing_vocals = 100;
      }
      this.muted.backing_vocals = false;
      this.applyGains();
      return this.getState();
    });
  }

  clearAiVocal(): Promise<MixerEngineState> {
    return this.enqueueOp(async () => {
      const src = this.activeSources.ai_vocals;
      if (src) {
        this.stopSourceNode(src);
        delete this.activeSources.ai_vocals;
      }
      delete this.buffers.ai_vocals;
      this.levels.ai_vocals = 0;
      this.muted.ai_vocals = false;
      this.solo.ai_vocals = false;
      this.applyGains();
      return this.getState();
    });
  }

  replaceStemBlob(stem: StemName, blob: Blob): Promise<MixerEngineState> {
    const gen = this.loadGeneration;
    return this.enqueueOp(async () => {
      if (this.disposed || gen !== this.loadGeneration) {
        return this.getState();
      }
      const ctx = this.getAudioContext();
      const decoded = await this.decodeBlobToBuffer(ctx, blob);
      if (this.disposed || gen !== this.loadGeneration) {
        return this.getState();
      }

      this.buffers[stem] = decoded;
      this.durationSec = Math.max(this.durationSec, decoded.duration);

      if (this.isPlaying && this.backend !== 'idle') {
        const resumePos = this.getRawSourceTime();
        const startAt = ctx.currentTime + 0.02;
        this.anchorInputSec = resumePos;
        this.anchorCtxTime = startAt;
        this.stopActiveSources();
        this.startActiveSources(startAt, resumePos);
      }

      this.applyGains();
      return this.getState();
    });
  }

  async loadSingleFileAsDemoSplit(file: File): Promise<MixerEngineState> {
    const ctx = this.getAudioContext();
    const decoded = await this.decodeBlobToBuffer(ctx, file);
    const silent = ctx.createBuffer(decoded.numberOfChannels, decoded.length, decoded.sampleRate);
    return this.loadBuffers({
      vocals: silent,
      guitar: silent,
      drums: silent,
      others: decoded,
    });
  }

  async unlockAudio(): Promise<boolean> {
    const ctx = this.getAudioContext();
    if (ctx.state === 'running') {
      this.needsGestureResume = false;
      return true;
    }
    try {
      await Promise.race([
        ctx.resume(),
        new Promise<void>((resolve) => setTimeout(resolve, 250)),
      ]);
    } catch {
      // Autoplay blocked until user gesture
    }
    const running = (ctx.state as AudioContextState) === 'running';
    if (running) {
      this.needsGestureResume = false;
    }
    return running;
  }

  unload(): Promise<void> {
    this.loadGeneration++;
    return this.enqueueOp(() => this.unloadInternal());
  }

  async play(): Promise<boolean> {
    // Synchronously trigger AudioContext.resume() inside user gesture stack (critical for iOS/iPadOS Safari)
    if (this.ctx && this.ctx.state !== 'running') {
      void this.ctx.resume().catch(() => {});
    }
    return this.enqueueOp(async () => {
      if (this.disposed || this.backend === 'idle') return false;
      if (this.isPlaying) return true;
      const unlocked = await this.unlockAudio();
      const ctx = this.getAudioContext();
      if (!unlocked || ctx.state !== 'running') {
        return false;
      }

      if (this.anchorInputSec >= this.durationSec - 0.05) {
        this.anchorInputSec = 0;
      }

      await this.applyAudioRouting();

      const startAt = ctx.currentTime + 0.04;
      this.anchorCtxTime = startAt;
      this.isPlaying = true;

      // Ensure masterGain is cleanly restored (prevents leftover fade-in automation sticking low)
      if (this.masterGain) {
        const targetGain = Math.max(0, Math.min(1, this.masterVolume / 100));
        const now = ctx.currentTime;
        this.masterGain.gain.cancelScheduledValues(now);
        this.masterGain.gain.setValueAtTime(this.masterGain.gain.value, now);
        this.masterGain.gain.linearRampToValueAtTime(targetGain, startAt + 0.02);
      }

      if (this.backend === 'signalsmith-stretch') {
        await this.activateStretchNodes(Math.max(ctx.currentTime, startAt - 0.01));
      }

      this.stopActiveSources();
      this.startActiveSources(startAt, this.anchorInputSec);
      this.startEndedWatcher();
      return true;
    });
  }

  /**
   * Starts 4-stem playback at the EXACT fresh live timestamp (sampled AFTER AudioContext unlock
   * and FLAC decoding) with a zero-click smooth linear fade-in so mid-song handoffs from YouTube
   * audio never jump backwards or pop.
   */
  async playSmoothHandoff(
    getFreshTimeSec: () => number,
    fadeInMs = 180
  ): Promise<{ started: boolean; handoffSec: number }> {
    return this.enqueueOp(async () => {
      if (this.disposed || this.backend === 'idle') {
        return { started: false, handoffSec: 0 };
      }
      const unlocked = await this.unlockAudio();
      const ctx = this.getAudioContext();
      if (!unlocked || ctx.state !== 'running') {
        return { started: false, handoffSec: Math.max(0, getFreshTimeSec()) };
      }

      if (this.isPlaying) {
        return { started: true, handoffSec: this.getCurrentTime() };
      }

      await this.applyAudioRouting();

      const leadSec = 0.045;
      const liveSec = Math.max(0, getFreshTimeSec());
      const maxStart = Math.max(0, this.durationSec - 0.1);
      const handoffSec = Math.max(0, Math.min(maxStart, liveSec > 0.05 ? liveSec + leadSec : 0));

      const startAt = ctx.currentTime + leadSec;
      this.anchorInputSec = handoffSec;
      this.anchorCtxTime = startAt;
      this.isPlaying = true;

      const targetGain = Math.max(0.0001, Math.min(1, this.masterVolume / 100));
      if (this.masterGain) {
        const now = ctx.currentTime;
        const fadeSec = Math.max(0.02, fadeInMs / 1000);
        this.masterGain.gain.cancelScheduledValues(now);
        this.masterGain.gain.setValueAtTime(0.0001, now);
        this.masterGain.gain.setValueAtTime(0.0001, startAt);
        this.masterGain.gain.linearRampToValueAtTime(targetGain, startAt + fadeSec);
      }

      if (this.backend === 'signalsmith-stretch') {
        await this.activateStretchNodes(Math.max(ctx.currentTime, startAt - 0.01));
      }

      this.stopActiveSources();
      this.startActiveSources(startAt, handoffSec);
      this.startEndedWatcher();
      return { started: true, handoffSec };
    });
  }

  async pause(): Promise<void> {
    return this.enqueueOp(() => this.pauseInternal());
  }

  async seek(targetSec: number): Promise<void> {
    return this.enqueueOp(async () => {
      const clamped = Math.max(0, Math.min(this.durationSec, targetSec));
      this.anchorInputSec = clamped;
      if (!this.ctx || !this.isPlaying) return;

      const startAt = this.ctx.currentTime + 0.02;
      this.anchorCtxTime = startAt;
      this.stopActiveSources();
      this.startActiveSources(startAt, clamped);
    });
  }

  setStemLevel(channel: MixerChannelName, value: number): void {
    const maxVal = channel === 'ai_vocals' ? 150 : 100;
    this.levels[channel] = Math.max(0, Math.min(maxVal, Math.round(value)));
    this.applyGains();
  }

  setChannelLevel(channel: MixerChannelName, value: number): void {
    this.setStemLevel(channel, value);
  }

  setMuted(channel: MixerChannelName, isMuted: boolean): void {
    this.muted[channel] = isMuted;
    this.applyGains();
  }

  setChannelMuted(channel: MixerChannelName, isMuted: boolean): void {
    this.setMuted(channel, isMuted);
  }

  toggleMute(channel: MixerChannelName): void {
    this.muted[channel] = !this.muted[channel];
    this.applyGains();
  }

  toggleSolo(channel: MixerChannelName): void {
    this.solo[channel] = !this.solo[channel];
    this.applyGains();
  }

  setChannelSolo(channel: MixerChannelName, isSolo: boolean): void {
    this.solo[channel] = isSolo;
    this.applyGains();
  }

  setMasterVolume(value: number): void {
    this.masterVolume = Math.max(0, Math.min(100, Math.round(value)));
    if (this.masterGain && this.ctx) {
      this.masterGain.gain.setTargetAtTime(this.masterVolume / 100, this.ctx.currentTime, 0.015);
    }
  }

  async setPitch(semitones: number): Promise<void> {
    const next = Math.max(-6, Math.min(6, Math.round(semitones)));
    return this.enqueueOp(async () => {
      this.pitchSemitones = next;
      await this.syncPitchTempoLive();
    });
  }

  async setTempo(rate: number): Promise<void> {
    const clamped = Math.max(0.75, Math.min(1.25, Math.round(rate * 20) / 20));
    return this.enqueueOp(async () => {
      if (this.isPlaying && this.ctx) {
        this.anchorInputSec = this.getRawSourceTime();
        this.anchorCtxTime = this.ctx.currentTime;
      }
      this.tempoRate = clamped;
      await this.syncPitchTempoLive();
    });
  }

  async setLockDrumsPitch(locked: boolean): Promise<void> {
    return this.enqueueOp(async () => {
      this.lockDrumsPitch = locked;
      await this.syncPitchTempoLive();
    });
  }

  async resetAll(): Promise<void> {
    return this.enqueueOp(async () => {
      this.levels = {
        vocals: 100,
        backing_vocals: 100,
        ai_vocals: this.buffers.ai_vocals ? 100 : 0,
        guitar: 100,
        drums: 100,
        others: 100,
      };
      this.muted = {
        vocals: false,
        backing_vocals: false,
        ai_vocals: false,
        guitar: false,
        drums: false,
        others: false,
      };
      this.solo = {
        vocals: false,
        backing_vocals: false,
        ai_vocals: false,
        guitar: false,
        drums: false,
        others: false,
      };
      if (this.isPlaying && this.ctx) {
        this.anchorInputSec = this.getRawSourceTime();
        this.anchorCtxTime = this.ctx.currentTime;
      }
      this.pitchSemitones = 0;
      this.tempoRate = 1.0;
      this.applyGains();
      await this.syncPitchTempoLive();
    });
  }

  isPlayingNow(): boolean {
    return this.isPlaying;
  }

  isClockAdvancing(): boolean {
    return Boolean(this.isPlaying && this.ctx && this.ctx.state === 'running');
  }

  getDurationSec(): number {
    return this.durationSec;
  }

  getCurrentTime(): number {
    if (!this.ctx || !this.isPlaying) return this.anchorInputSec;
    const raw = this.getRawSourceTime() - this.activeLatencySec;
    return Math.max(0, Math.min(this.durationSec, raw));
  }

  getMeterLevels(): StemMeterSnapshot {
    const snapshot: StemMeterSnapshot = {
      vocals: 0,
      backing_vocals: 0,
      ai_vocals: 0,
      guitar: 0,
      drums: 0,
      others: 0,
    };
    if (!this.isPlaying) return snapshot;

    for (const ch of MIXER_CHANNELS) {
      if (!this.buffers[ch]) continue;
      const analyser = this.stemAnalysers[ch];
      if (!analyser) continue;
      analyser.getFloatTimeDomainData(this.analyserScratch);
      let sum = 0;
      for (let i = 0; i < this.analyserScratch.length; i++) {
        sum += this.analyserScratch[i] * this.analyserScratch[i];
      }
      const rms = Math.sqrt(sum / this.analyserScratch.length);
      snapshot[ch] = Math.min(100, Math.round(rms * 320));
    }
    return snapshot;
  }

  getState(): MixerEngineState {
    return {
      loaded: this.backend !== 'idle',
      hasBackingVocalLoaded: Boolean(this.buffers.backing_vocals),
      hasAiVocalLoaded: Boolean(this.buffers.ai_vocals),
      engineBackend: this.backend,
      audioContextState: this.ctx ? this.ctx.state : 'uninitialized',
      isPlaying: this.isPlaying,
      durationSec: this.durationSec,
      currentTimeSec: this.getCurrentTime(),
      levels: { ...this.levels },
      muted: { ...this.muted },
      solo: { ...this.solo },
      masterVolume: this.masterVolume,
      pitchSemitones: this.pitchSemitones,
      tempoRate: this.tempoRate,
      lockDrumsPitch: this.lockDrumsPitch,
    };
  }

  dispose(): Promise<void> {
    this.loadGeneration++;
    this.disposed = true;
    if (this.interruptCheckTimer) {
      clearTimeout(this.interruptCheckTimer);
      this.interruptCheckTimer = null;
    }
    this.onAudioInterruptedCallback = null;
    return this.enqueueOp(async () => {
      await this.stopInternal();
      this.detachGestureRecovery();

      await this.disposeStretchNode(this.melodicStretch);
      await this.disposeStretchNode(this.drumsStretch);
      this.melodicStretch = null;
      this.drumsStretch = null;
      this.melodicStretchCheaper = null;
      this.drumsStretchCheaper = null;
      this.melodicStretchLatencySec = 0;
      this.activeLatencySec = 0;

      this.buffers = {};
      this.stemGains = {};
      this.stemAnalysers = {};
      this.melodicBus = null;
      this.drumsBus = null;
      this.drumsDelay = null;
      this.masterHeadroom = null;
      this.masterLimiter = null;
      this.masterGain = null;
      this.backend = 'idle';
      this.durationSec = 0;
      this.anchorInputSec = 0;

      if (this.ctx) {
        this.ctx.onstatechange = null;
        await this.ctx.close().catch(() => {});
        this.ctx = null;
      }
    });
  }

  private enqueueOp<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.opChain.then(fn, fn);
    this.opChain = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private withTimeout<T>(promise: Promise<T>, ms = 150): Promise<T | undefined> {
    return Promise.race([
      promise.catch(() => undefined),
      new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), ms)),
    ]);
  }

  private async decodeBlobToBuffer(ctx: AudioContext, blob: Blob): Promise<AudioBuffer> {
    const ab = await blob.arrayBuffer();
    return ctx.decodeAudioData(ab);
  }

  private getRawSourceTime(): number {
    if (!this.ctx || !this.isPlaying) return this.anchorInputSec;
    const elapsed = Math.max(0, this.ctx.currentTime - this.anchorCtxTime);
    return Math.min(this.durationSec, this.anchorInputSec + elapsed * this.tempoRate);
  }

  private needsStretch(): boolean {
    return this.pitchSemitones !== 0 || Math.abs(this.tempoRate - 1.0) >= 0.001;
  }

  private getTempoPitchCompensation(): number {
    return -12 * Math.log2(this.tempoRate);
  }

  private async loadBuffersInternal(
    stems: DecodedStemBuffers,
    gen: number
  ): Promise<MixerEngineState> {
    if (this.disposed || gen !== this.loadGeneration) {
      return this.getState();
    }
    const ctx = this.getAudioContext();
    await this.stopInternal();

    if (this.disposed || gen !== this.loadGeneration) {
      return this.getState();
    }

    this.buffers = { ...stems };
    if (!stems.backing_vocals) {
      delete this.buffers.backing_vocals;
      this.muted.backing_vocals = false;
      this.solo.backing_vocals = false;
    }
    this.levels.ai_vocals = 0;
    this.muted.ai_vocals = false;
    this.solo.ai_vocals = false;

    this.durationSec = Math.max(
      stems.vocals.duration,
      stems.backing_vocals?.duration ?? 0,
      stems.guitar.duration,
      stems.drums.duration,
      stems.others.duration
    );
    this.anchorInputSec = 0;
    this.anchorCtxTime = ctx.currentTime;

    // Default native-first backend; applyAudioRouting() will engage live stretch only if pitch/tempo != default
    this.backend = 'web-audio-native';
    await this.applyAudioRouting();
    this.applyGains();
    return this.getState();
  }

  private async unloadInternal(): Promise<void> {
    await this.stopInternal();
    this.connectNativeBypass();
    this.buffers = {};
    this.levels.ai_vocals = 0;
    this.muted.ai_vocals = false;
    this.solo.ai_vocals = false;
    this.backend = 'idle';
    this.durationSec = 0;
    this.anchorInputSec = 0;
    this.activeLatencySec = 0;
    this.applyGains();
  }

  private async pauseInternal(): Promise<void> {
    if (!this.isPlaying || !this.ctx) return;
    this.anchorInputSec = this.getCurrentTime();
    this.isPlaying = false;
    this.stopEndedWatcher();
    this.stopActiveSources();
    await this.stopStretchNodes();
  }

  private async createLiveStretchNode(ctx: AudioContext): Promise<StretchNode> {
    const mod = await import('signalsmith-stretch');
    const SignalsmithStretch = mod.default;

    // Live-input stereo AudioWorkletNode (NO addBuffers — zero PCM buffer duplication)
    const node = await SignalsmithStretch(ctx, {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [2],
    });
    node.onprocessorerror = () => {
      void this.handleStretchProcessorError();
    };
    await this.configureStretchNode(node);
    return node;
  }

  private async configureStretchNode(node: StretchNode): Promise<void> {
    if (this.preferCheaperStretch) {
      await node.configure({ preset: 'cheaper', blockMs: 0, splitComputation: true });
    } else {
      await node.configure({ blockMs: 100, intervalMs: 40, splitComputation: true });
    }
  }

  private async reconfigurePooledStretchNodes(): Promise<void> {
    if (this.melodicStretch && this.melodicStretchCheaper !== this.preferCheaperStretch) {
      await this.configureStretchNode(this.melodicStretch);
      this.melodicStretchCheaper = this.preferCheaperStretch;
      this.melodicStretchLatencySec = Math.max(0, await this.melodicStretch.latency());
    }
    if (this.drumsStretch && this.drumsStretchCheaper !== this.preferCheaperStretch) {
      await this.configureStretchNode(this.drumsStretch);
      this.drumsStretchCheaper = this.preferCheaperStretch;
    }
  }

  private async ensureMelodicStretch(ctx: AudioContext): Promise<StretchNode> {
    if (!this.melodicStretch) {
      this.melodicStretch = await this.createLiveStretchNode(ctx);
      this.melodicStretchCheaper = this.preferCheaperStretch;
      this.melodicStretchLatencySec = Math.max(0, await this.melodicStretch.latency());
    } else if (this.melodicStretchCheaper !== this.preferCheaperStretch) {
      await this.configureStretchNode(this.melodicStretch);
      this.melodicStretchCheaper = this.preferCheaperStretch;
      this.melodicStretchLatencySec = Math.max(0, await this.melodicStretch.latency());
    }
    return this.melodicStretch;
  }

  private async ensureDrumsStretch(ctx: AudioContext): Promise<StretchNode> {
    if (!this.drumsStretch) {
      this.drumsStretch = await this.createLiveStretchNode(ctx);
      this.drumsStretchCheaper = this.preferCheaperStretch;
    } else if (this.drumsStretchCheaper !== this.preferCheaperStretch) {
      await this.configureStretchNode(this.drumsStretch);
      this.drumsStretchCheaper = this.preferCheaperStretch;
    }
    return this.drumsStretch;
  }

  private disconnectBusGraph(): void {
    try {
      this.melodicBus?.disconnect();
    } catch {
      // ignore
    }
    try {
      this.drumsBus?.disconnect();
    } catch {
      // ignore
    }
    try {
      this.drumsDelay?.disconnect();
    } catch {
      // ignore
    }
    try {
      this.melodicStretch?.disconnect();
    } catch {
      // ignore
    }
    try {
      this.drumsStretch?.disconnect();
    } catch {
      // ignore
    }
  }

  private connectNativeBypass(): void {
    if (!this.melodicBus || !this.drumsBus || !this.masterHeadroom) return;
    if (this.routingMode === 'native-bypass') {
      this.activeLatencySec = 0;
      return;
    }
    this.disconnectBusGraph();
    this.melodicBus.connect(this.masterHeadroom);
    this.drumsBus.connect(this.masterHeadroom);
    this.routingMode = 'native-bypass';
    this.activeLatencySec = 0;
  }

  private async applyAudioRouting(): Promise<void> {
    if (!this.ctx || !this.melodicBus || !this.drumsBus || !this.drumsDelay || !this.masterHeadroom) {
      return;
    }
    if (this.backend === 'idle') return;

    const useStretch = this.needsStretch();
    if (!useStretch) {
      this.connectNativeBypass();
      await this.stopStretchNodes();
      this.backend = 'web-audio-native';
      this.activeLatencySec = 0;
      return;
    }

    if (this.stretchUnavailable) {
      this.connectNativeBypass();
      this.backend = 'web-audio-fallback';
      this.activeLatencySec = 0;
      return;
    }

    const tempoChanged = Math.abs(this.tempoRate - 1.0) >= 0.001;
    const targetMode: RoutingMode = !this.lockDrumsPitch
      ? 'stretch-shared'
      : tempoChanged
        ? 'stretch-dual'
        : 'stretch-drums-delay';

    try {
      const melodicNode = await this.ensureMelodicStretch(this.ctx);
      let drumsNode: StretchNode | null = null;
      if (targetMode === 'stretch-dual') {
        drumsNode = await this.ensureDrumsStretch(this.ctx);
      }

      if (this.routingMode !== targetMode) {
        this.disconnectBusGraph();
        this.melodicBus.connect(melodicNode);
        melodicNode.connect(this.masterHeadroom);

        if (targetMode === 'stretch-shared') {
          this.drumsBus.connect(melodicNode);
        } else if (targetMode === 'stretch-drums-delay') {
          this.drumsBus.connect(this.drumsDelay);
          this.drumsDelay.connect(this.masterHeadroom);
        } else if (targetMode === 'stretch-dual' && drumsNode) {
          this.drumsBus.connect(drumsNode);
          drumsNode.connect(this.masterHeadroom);
        }
        this.routingMode = targetMode;
      }

      const latencySec = Math.max(0, this.melodicStretchLatencySec);
      if (targetMode === 'stretch-drums-delay') {
        this.drumsDelay.delayTime.value = Math.max(0, Math.min(1.0, latencySec));
        if (this.drumsStretch) {
          await this.withTimeout(this.drumsStretch.stop());
        }
      } else if (targetMode === 'stretch-shared' && this.drumsStretch) {
        await this.withTimeout(this.drumsStretch.stop());
      }

      this.activeLatencySec = latencySec;
      this.backend = 'signalsmith-stretch';

      if (this.isPlaying) {
        await this.activateStretchNodes(this.ctx.currentTime);
      }
    } catch {
      // Clean fallback to native bypass without crashing playback
      this.stretchUnavailable = true;
      this.connectNativeBypass();
      this.backend = 'web-audio-fallback';
      this.activeLatencySec = 0;
      await this.disposeStretchNode(this.melodicStretch);
      await this.disposeStretchNode(this.drumsStretch);
      this.melodicStretch = null;
      this.drumsStretch = null;
      this.melodicStretchCheaper = null;
      this.drumsStretchCheaper = null;
      this.melodicStretchLatencySec = 0;
    }
  }

  private async activateStretchNodes(outputTime: number): Promise<void> {
    const tempoComp = this.getTempoPitchCompensation();
    const melodicSemi = this.pitchSemitones + tempoComp;

    const tasks: Promise<unknown>[] = [];
    if (this.melodicStretch) {
      tasks.push(
        this.melodicStretch.schedule({
          output: outputTime,
          active: true,
          semitones: melodicSemi,
        })
      );
    }
    if (this.routingMode === 'stretch-dual' && this.drumsStretch) {
      tasks.push(
        this.drumsStretch.schedule({
          output: outputTime,
          active: true,
          semitones: tempoComp,
        })
      );
    } else if (this.drumsStretch) {
      tasks.push(this.withTimeout(this.drumsStretch.stop()));
    }

    if (tasks.length > 0) {
      await Promise.all(tasks);
    }
  }

  private async stopStretchNodes(): Promise<void> {
    const tasks: Promise<unknown>[] = [];
    if (this.melodicStretch) {
      tasks.push(this.withTimeout(this.melodicStretch.stop()));
    }
    if (this.drumsStretch) {
      tasks.push(this.withTimeout(this.drumsStretch.stop()));
    }
    if (tasks.length > 0) {
      await Promise.all(tasks);
    }
  }

  private async handleStretchProcessorError(): Promise<void> {
    await this.enqueueOp(async () => {
      if (this.disposed || this.stretchUnavailable) return;
      this.stretchUnavailable = true;
      this.connectNativeBypass();
      this.activeLatencySec = 0;
      if (this.backend !== 'idle') {
        this.backend = 'web-audio-fallback';
      }

      await this.disposeStretchNode(this.melodicStretch);
      await this.disposeStretchNode(this.drumsStretch);
      this.melodicStretch = null;
      this.drumsStretch = null;
      this.melodicStretchCheaper = null;
      this.drumsStretchCheaper = null;
      this.melodicStretchLatencySec = 0;

      if (this.isPlaying) {
        this.applySourcePlaybackParams();
      }
    });
  }

  private async disposeStretchNode(node: StretchNode | null): Promise<void> {
    if (!node) return;
    node.onprocessorerror = null;
    await this.withTimeout(node.stop());
    await this.withTimeout(node.dropBuffers());
    try {
      node.disconnect();
    } catch {
      // ignore
    }
    try {
      node.port.onmessage = null;
      node.port.close();
    } catch {
      // ignore
    }
  }

  private applyGains(): void {
    const activeChannels = MIXER_CHANNELS.filter((ch) => {
      if (ch === 'ai_vocals') return Boolean(this.buffers.ai_vocals);
      if (ch === 'backing_vocals') return Boolean(this.buffers.backing_vocals);
      return true;
    });
    const anySolo = activeChannels.some((ch) => this.solo[ch]);
    const now = this.ctx?.currentTime ?? 0;

    for (const ch of MIXER_CHANNELS) {
      const gainNode = this.stemGains[ch];
      if (!gainNode) continue;

      const hasBuf = Boolean(this.buffers[ch]);
      const audible = hasBuf && (anySolo ? this.solo[ch] && !this.muted[ch] : !this.muted[ch]);
      const target = audible ? this.levels[ch] / 100 : 0;
      if (this.ctx) {
        gainNode.gain.setTargetAtTime(target, now, 0.015);
      } else {
        gainNode.gain.value = target;
      }
    }
  }

  private applySourcePlaybackParams(): void {
    for (const ch of MIXER_CHANNELS) {
      const src = this.activeSources[ch];
      if (!src) continue;
      if (this.backend === 'web-audio-native') {
        src.playbackRate.value = 1.0;
        src.detune.value = 0;
      } else if (this.backend === 'signalsmith-stretch') {
        src.playbackRate.value = this.tempoRate;
        src.detune.value = 0;
      } else {
        src.playbackRate.value = this.tempoRate;
        const semi = ch === 'drums' && this.lockDrumsPitch ? 0 : this.pitchSemitones;
        src.detune.value = semi * 100;
      }
    }
  }

  private async syncPitchTempoLive(): Promise<void> {
    if (!this.ctx || this.backend === 'idle') return;
    await this.applyAudioRouting();
    if (this.isPlaying) {
      this.applySourcePlaybackParams();
    }
  }

  private startActiveSources(when: number, offsetSec: number): void {
    if (!this.ctx) return;
    for (const ch of MIXER_CHANNELS) {
      const buf = this.buffers[ch];
      const gain = this.stemGains[ch];
      if (!buf || !gain) continue;

      const src = this.ctx.createBufferSource();
      src.buffer = buf;
      if (this.backend === 'web-audio-native') {
        src.playbackRate.value = 1.0;
        src.detune.value = 0;
      } else if (this.backend === 'signalsmith-stretch') {
        src.playbackRate.value = this.tempoRate;
        src.detune.value = 0;
      } else {
        src.playbackRate.value = this.tempoRate;
        const semi = ch === 'drums' && this.lockDrumsPitch ? 0 : this.pitchSemitones;
        src.detune.value = semi * 100;
      }
      src.connect(gain);
      src.start(when, Math.min(offsetSec, Math.max(0, buf.duration - 0.02)));
      this.activeSources[ch] = src;
    }
  }

  private stopSourceNode(src: AudioBufferSourceNode): void {
    src.onended = null;
    try {
      src.stop();
    } catch {
      // ignore if already stopped
    }
    try {
      src.disconnect();
    } catch {
      // ignore
    }
    try {
      src.buffer = null;
    } catch {
      // ignore if browser disallows clearing buffer after start
    }
  }

  private stopActiveSources(): void {
    for (const ch of MIXER_CHANNELS) {
      const src = this.activeSources[ch];
      if (src) {
        this.stopSourceNode(src);
      }
    }
    this.activeSources = {};
  }

  private async stopInternal(): Promise<void> {
    this.isPlaying = false;
    if (this.interruptCheckTimer) {
      clearTimeout(this.interruptCheckTimer);
      this.interruptCheckTimer = null;
    }
    this.stopEndedWatcher();
    this.stopActiveSources();
    await this.stopStretchNodes();
  }

  private startEndedWatcher(): void {
    this.stopEndedWatcher();
    this.endedWatcherTimer = setInterval(() => {
      if (!this.isPlaying) return;
      if (this.durationSec > 0 && this.getCurrentTime() >= this.durationSec - 0.08) {
        void this.pause().then(() => {
          this.anchorInputSec = this.durationSec;
          this.onEndedCallback?.();
        });
      }
    }, 150);
  }

  private stopEndedWatcher(): void {
    if (this.endedWatcherTimer) {
      clearInterval(this.endedWatcherTimer);
      this.endedWatcherTimer = null;
    }
  }

  private attachGestureRecovery(): void {
    if (typeof window === 'undefined' || this.gestureResumeHandler) return;
    this.gestureResumeHandler = () => {
      if (!this.ctx || this.disposed) return;
      if (this.needsGestureResume || (this.isPlaying && this.ctx.state !== 'running')) {
        void this.ctx
          .resume()
          .then(() => {
            if (this.ctx?.state === 'running') {
              this.needsGestureResume = false;
            }
          })
          .catch(() => {});
      }
    };
    window.addEventListener('pointerdown', this.gestureResumeHandler, { passive: true });
    window.addEventListener('touchstart', this.gestureResumeHandler, { passive: true });
    window.addEventListener('keydown', this.gestureResumeHandler, { passive: true });
  }

  private detachGestureRecovery(): void {
    if (typeof window === 'undefined' || !this.gestureResumeHandler) return;
    window.removeEventListener('pointerdown', this.gestureResumeHandler);
    window.removeEventListener('touchstart', this.gestureResumeHandler);
    window.removeEventListener('keydown', this.gestureResumeHandler);
    this.gestureResumeHandler = null;
  }
}
