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
  ai_vocals: number;
  guitar: number;
  drums: number;
  others: number;
}

export interface MixerEngineState {
  loaded: boolean;
  hasAiVocalLoaded: boolean;
  engineBackend: 'signalsmith-stretch' | 'web-audio-fallback' | 'idle';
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

/**
 * Browser-only 4+1 Channel JBL BandBox Trio Web Audio Engine.
 * - Independent GainNode (0..100%) + Mute/Solo + live RMS AnalyserNode per channel:
 *   `vocals` (original artist), `ai_vocals` (RVC cloned voice), `guitar`, `drums`, `others`
 * - Plays original artist vocals AND cloned AI voice simultaneously (Duet / Harmony / Solo AI)
 * - Synchronized real-time Pitch (±6 semitones) & Tempo (0.75x..1.25x) via SignalsmithStretch AudioWorklet/WASM
 * - Optional "Lock Drums Pitch" so kick/snare stay natural when transposing vocal key
 * - Automatic fallback to standard AudioBufferSourceNode if AudioWorklet is unavailable
 */
export class StemMixerEngine {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private stemGains: Partial<Record<MixerChannelName, GainNode>> = {};
  private stemAnalysers: Partial<Record<MixerChannelName, AnalyserNode>> = {};
  private analyserScratch = new Float32Array(256);

  private stretchNodes: Partial<Record<MixerChannelName, StretchNode>> = {};
  private fallbackSources: Partial<Record<MixerChannelName, AudioBufferSourceNode>> = {};
  private buffers: Partial<Record<MixerChannelName, AudioBuffer>> = {};

  private backend: MixerEngineState['engineBackend'] = 'idle';
  private durationSec = 0;
  private isPlaying = false;
  private anchorInputSec = 0;
  private anchorCtxTime = 0;

  private levels: MixerLevels = {
    vocals: 100,
    ai_vocals: 0,
    guitar: 100,
    drums: 100,
    others: 100,
  };
  private muted: MixerFlags = {
    vocals: false,
    ai_vocals: false,
    guitar: false,
    drums: false,
    others: false,
  };
  private solo: MixerFlags = {
    vocals: false,
    ai_vocals: false,
    guitar: false,
    drums: false,
    others: false,
  };
  private masterVolume = 90;
  private pitchSemitones = 0;
  private tempoRate = 1.0;
  private lockDrumsPitch = true;

  private onEndedCallback: (() => void) | null = null;
  private endedWatcherTimer: ReturnType<typeof setInterval> | null = null;

  getAudioContext(): AudioContext {
    if (!this.ctx) {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.ctx = new AudioCtx();
      this.masterGain = this.ctx.createGain();
      this.masterGain.gain.value = this.masterVolume / 100;
      this.masterGain.connect(this.ctx.destination);

      for (const ch of MIXER_CHANNELS) {
        const gain = this.ctx.createGain();
        const analyser = this.ctx.createAnalyser();
        analyser.fftSize = 256;
        analyser.smoothingTimeConstant = 0.72;
        gain.connect(analyser);
        analyser.connect(this.masterGain);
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

  async loadBuffers(stems: Record<StemName, AudioBuffer>): Promise<MixerEngineState> {
    const ctx = this.getAudioContext();
    await this.stopInternal();

    // Clear previous AI vocal track on track switch
    const prevAiNode = this.stretchNodes.ai_vocals;
    if (prevAiNode) {
      try {
        await prevAiNode.stop();
        prevAiNode.disconnect();
      } catch {
        // ignore cleanup errors
      }
    }
    delete this.stretchNodes.ai_vocals;
    this.buffers = { ...stems };
    this.levels.ai_vocals = 0;
    this.muted.ai_vocals = false;
    this.solo.ai_vocals = false;

    this.durationSec = Math.max(
      stems.vocals.duration,
      stems.guitar.duration,
      stems.drums.duration,
      stems.others.duration
    );
    this.anchorInputSec = 0;
    this.anchorCtxTime = ctx.currentTime;

    // Try SignalsmithStretch AudioWorklet/WASM first for independent Pitch + Tempo
    try {
      for (const stem of STEM_NAMES) {
        const oldNode = this.stretchNodes[stem];
        if (oldNode) {
          try {
            await oldNode.stop();
            oldNode.disconnect();
          } catch {
            // ignore cleanup errors
          }
        }

        this.stretchNodes[stem] = await this.createStretchNode(ctx, stem, stems[stem]);
      }
      this.backend = 'signalsmith-stretch';
    } catch {
      // Fallback: standard Web Audio AudioBufferSourceNode
      this.stretchNodes = {};
      this.backend = 'web-audio-fallback';
    }

    this.applyGains();
    return this.getState();
  }

  /**
   * Decodes 4 stem blobs into Web Audio AudioBuffers using the active AudioContext
   * WITHOUT touching currently playing nodes or buffers (safe for background RAM pre-decode!).
   */
  async decodeBlobsToBuffers(blobs: Record<StemName, Blob>): Promise<Record<StemName, AudioBuffer>> {
    const ctx = this.getAudioContext();
    const decodedEntries = await Promise.all(
      STEM_NAMES.map(async (stem) => {
        const ab = await blobs[stem].arrayBuffer();
        const decoded = await ctx.decodeAudioData(ab.slice(0));
        return [stem, decoded] as const;
      })
    );
    return Object.fromEntries(decodedEntries) as Record<StemName, AudioBuffer>;
  }

  async loadBlobs(blobs: Record<StemName, Blob>): Promise<MixerEngineState> {
    const map = await this.decodeBlobsToBuffers(blobs);
    return this.loadBuffers(map);
  }

  /**
   * Loads an RVC cloned voice track onto the independent 5th channel (`ai_vocals`)
   * without touching the original artist `vocals` channel — enabling simultaneous Duet
   * or instant solo switching with sample-accurate phase alignment.
   */
  async setAiVocalBlob(blob: Blob): Promise<MixerEngineState> {
    const ctx = this.getAudioContext();
    const ab = await blob.arrayBuffer();
    const decoded = await ctx.decodeAudioData(ab.slice(0));

    this.buffers.ai_vocals = decoded;
    this.durationSec = Math.max(this.durationSec, decoded.duration);

    if (this.backend === 'signalsmith-stretch') {
      const oldNode = this.stretchNodes.ai_vocals;
      const newNode = await this.createStretchNode(ctx, 'ai_vocals', decoded);
      if (oldNode) {
        try {
          await oldNode.stop();
          oldNode.disconnect();
        } catch {
          // ignore cleanup errors
        }
      }
      this.stretchNodes.ai_vocals = newNode;

      if (this.isPlaying) {
        const resumePos = this.getCurrentTime();
        const startAt = ctx.currentTime + 0.03;
        this.anchorInputSec = resumePos;
        this.anchorCtxTime = startAt;
        await Promise.all(
          MIXER_CHANNELS.map((ch) => {
            const n = this.stretchNodes[ch];
            if (!n) return Promise.resolve();
            const semi = ch === 'drums' && this.lockDrumsPitch ? 0 : this.pitchSemitones;
            return n.schedule({
              output: startAt,
              active: true,
              input: resumePos,
              rate: this.tempoRate,
              semitones: semi,
            });
          })
        );
      }
    } else if (this.backend === 'web-audio-fallback' && this.isPlaying) {
      const resumePos = this.getCurrentTime();
      const startAt = ctx.currentTime + 0.02;
      this.anchorInputSec = resumePos;
      this.anchorCtxTime = startAt;
      this.stopFallbackSources();
      this.startFallbackSources(startAt, resumePos);
    }

    if (this.levels.ai_vocals === 0) {
      this.levels.ai_vocals = 100;
    }
    this.muted.ai_vocals = false;
    this.applyGains();
    return this.getState();
  }

  async clearAiVocal(): Promise<MixerEngineState> {
    const node = this.stretchNodes.ai_vocals;
    if (node) {
      try {
        await node.stop();
        node.disconnect();
      } catch {
        // ignore
      }
      delete this.stretchNodes.ai_vocals;
    }
    const fb = this.fallbackSources.ai_vocals;
    if (fb) {
      try {
        fb.stop();
        fb.disconnect();
      } catch {
        // ignore
      }
      delete this.fallbackSources.ai_vocals;
    }
    delete this.buffers.ai_vocals;
    this.levels.ai_vocals = 0;
    this.muted.ai_vocals = false;
    this.solo.ai_vocals = false;
    this.applyGains();
    return this.getState();
  }

  async replaceStemBlob(stem: StemName, blob: Blob): Promise<MixerEngineState> {
    const ctx = this.getAudioContext();
    const ab = await blob.arrayBuffer();
    const decoded = await ctx.decodeAudioData(ab.slice(0));

    this.buffers[stem] = decoded;
    this.durationSec = Math.max(this.durationSec, decoded.duration);

    if (this.backend === 'signalsmith-stretch') {
      const oldNode = this.stretchNodes[stem];
      const newNode = await this.createStretchNode(ctx, stem, decoded);
      if (oldNode) {
        try {
          await oldNode.stop();
          oldNode.disconnect();
        } catch {
          // ignore cleanup errors
        }
      }
      this.stretchNodes[stem] = newNode;

      if (this.isPlaying) {
        const resumePos = this.getCurrentTime();
        const startAt = ctx.currentTime + 0.03;
        this.anchorInputSec = resumePos;
        this.anchorCtxTime = startAt;
        await Promise.all(
          MIXER_CHANNELS.map((ch) => {
            const n = this.stretchNodes[ch];
            if (!n) return Promise.resolve();
            const semi = ch === 'drums' && this.lockDrumsPitch ? 0 : this.pitchSemitones;
            return n.schedule({
              output: startAt,
              active: true,
              input: resumePos,
              rate: this.tempoRate,
              semitones: semi,
            });
          })
        );
      }
    } else if (this.backend === 'web-audio-fallback' && this.isPlaying) {
      const resumePos = this.getCurrentTime();
      const startAt = ctx.currentTime + 0.02;
      this.anchorInputSec = resumePos;
      this.anchorCtxTime = startAt;
      this.stopFallbackSources();
      this.startFallbackSources(startAt, resumePos);
    }

    this.applyGains();
    return this.getState();
  }

  async loadSingleFileAsDemoSplit(file: File): Promise<MixerEngineState> {
    const ctx = this.getAudioContext();
    const ab = await file.arrayBuffer();
    const decoded = await ctx.decodeAudioData(ab.slice(0));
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
    if (ctx.state === 'running') return true;
    try {
      await Promise.race([
        ctx.resume(),
        new Promise<void>((resolve) => setTimeout(resolve, 250)),
      ]);
    } catch {
      // Autoplay blocked until user gesture
    }
    return (ctx.state as AudioContextState) === 'running';
  }

  async unload(): Promise<void> {
    await this.stopInternal();
    for (const ch of MIXER_CHANNELS) {
      const node = this.stretchNodes[ch];
      if (node) {
        try {
          await node.stop();
          node.disconnect();
        } catch {
          // ignore
        }
      }
    }
    this.stretchNodes = {};
    this.buffers = {};
    this.levels.ai_vocals = 0;
    this.muted.ai_vocals = false;
    this.solo.ai_vocals = false;
    this.backend = 'idle';
    this.durationSec = 0;
    this.anchorInputSec = 0;
  }

  async play(): Promise<boolean> {
    if (this.backend === 'idle') return false;
    if (this.isPlaying) return true;
    const unlocked = await this.unlockAudio();
    const ctx = this.getAudioContext();
    if (!unlocked || ctx.state !== 'running') {
      return false;
    }

    if (this.anchorInputSec >= this.durationSec - 0.05) {
      this.anchorInputSec = 0;
    }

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
      await Promise.all(
        MIXER_CHANNELS.map((ch) => {
          const node = this.stretchNodes[ch];
          if (!node) return Promise.resolve();
          const semi = ch === 'drums' && this.lockDrumsPitch ? 0 : this.pitchSemitones;
          return node.schedule({
            output: startAt,
            active: true,
            input: this.anchorInputSec,
            rate: this.tempoRate,
            semitones: semi,
          });
        })
      );
    } else {
      this.startFallbackSources(startAt, this.anchorInputSec);
    }

    this.startEndedWatcher();
    return true;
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
    if (this.backend === 'idle') return { started: false, handoffSec: 0 };
    const unlocked = await this.unlockAudio();
    const ctx = this.getAudioContext();
    if (!unlocked || ctx.state !== 'running') {
      return { started: false, handoffSec: Math.max(0, getFreshTimeSec()) };
    }

    if (this.isPlaying) {
      return { started: true, handoffSec: this.getCurrentTime() };
    }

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
      await Promise.all(
        MIXER_CHANNELS.map((ch) => {
          const node = this.stretchNodes[ch];
          if (!node) return Promise.resolve();
          const semi = ch === 'drums' && this.lockDrumsPitch ? 0 : this.pitchSemitones;
          return node.schedule({
            output: startAt,
            active: true,
            input: handoffSec,
            rate: this.tempoRate,
            semitones: semi,
          });
        })
      );
    } else {
      this.startFallbackSources(startAt, handoffSec);
    }

    this.startEndedWatcher();
    return { started: true, handoffSec };
  }

  async pause(): Promise<void> {
    if (!this.isPlaying || !this.ctx) return;
    this.anchorInputSec = this.getCurrentTime();
    this.isPlaying = false;
    this.stopEndedWatcher();

    if (this.backend === 'signalsmith-stretch') {
      const now = this.ctx.currentTime;
      await Promise.all(
        MIXER_CHANNELS.map((ch) => {
          const node = this.stretchNodes[ch];
          if (!node) return Promise.resolve();
          return node.schedule({ output: now, active: false });
        })
      );
    } else {
      this.stopFallbackSources();
    }
  }

  async seek(targetSec: number): Promise<void> {
    const clamped = Math.max(0, Math.min(this.durationSec, targetSec));
    this.anchorInputSec = clamped;
    if (!this.ctx) return;

    if (!this.isPlaying) return;

    const startAt = this.ctx.currentTime + 0.02;
    this.anchorCtxTime = startAt;

    if (this.backend === 'signalsmith-stretch') {
      await Promise.all(
        MIXER_CHANNELS.map((ch) => {
          const node = this.stretchNodes[ch];
          if (!node) return Promise.resolve();
          const semi = ch === 'drums' && this.lockDrumsPitch ? 0 : this.pitchSemitones;
          return node.schedule({
            output: startAt,
            active: true,
            input: clamped,
            rate: this.tempoRate,
            semitones: semi,
          });
        })
      );
    } else {
      this.stopFallbackSources();
      this.startFallbackSources(startAt, clamped);
    }
  }

  setStemLevel(channel: MixerChannelName, value: number): void {
    this.levels[channel] = Math.max(0, Math.min(100, Math.round(value)));
    this.applyGains();
  }

  setMuted(channel: MixerChannelName, isMuted: boolean): void {
    this.muted[channel] = isMuted;
    this.applyGains();
  }

  toggleMute(channel: MixerChannelName): void {
    this.muted[channel] = !this.muted[channel];
    this.applyGains();
  }

  toggleSolo(channel: MixerChannelName): void {
    this.solo[channel] = !this.solo[channel];
    this.applyGains();
  }

  setMasterVolume(value: number): void {
    this.masterVolume = Math.max(0, Math.min(100, Math.round(value)));
    if (this.masterGain && this.ctx) {
      this.masterGain.gain.setTargetAtTime(this.masterVolume / 100, this.ctx.currentTime, 0.015);
    }
  }

  async setPitch(semitones: number): Promise<void> {
    this.pitchSemitones = Math.max(-6, Math.min(6, Math.round(semitones)));
    await this.syncPitchTempoLive();
  }

  async setTempo(rate: number): Promise<void> {
    const clamped = Math.max(0.75, Math.min(1.25, Math.round(rate * 20) / 20));
    if (this.isPlaying && this.ctx) {
      this.anchorInputSec = this.getCurrentTime();
      this.anchorCtxTime = this.ctx.currentTime;
    }
    this.tempoRate = clamped;
    await this.syncPitchTempoLive();
  }

  async setLockDrumsPitch(locked: boolean): Promise<void> {
    this.lockDrumsPitch = locked;
    await this.syncPitchTempoLive();
  }

  async resetAll(): Promise<void> {
    this.levels = {
      vocals: 100,
      ai_vocals: this.buffers.ai_vocals ? 100 : 0,
      guitar: 100,
      drums: 100,
      others: 100,
    };
    this.muted = {
      vocals: false,
      ai_vocals: false,
      guitar: false,
      drums: false,
      others: false,
    };
    this.solo = {
      vocals: false,
      ai_vocals: false,
      guitar: false,
      drums: false,
      others: false,
    };
    this.pitchSemitones = 0;
    this.tempoRate = 1.0;
    this.applyGains();
    await this.syncPitchTempoLive();
  }

  getCurrentTime(): number {
    if (!this.ctx || !this.isPlaying) return this.anchorInputSec;
    const elapsed = Math.max(0, this.ctx.currentTime - this.anchorCtxTime);
    return Math.min(this.durationSec, this.anchorInputSec + elapsed * this.tempoRate);
  }

  getMeterLevels(): StemMeterSnapshot {
    const snapshot: StemMeterSnapshot = {
      vocals: 0,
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

  async dispose(): Promise<void> {
    await this.stopInternal();
    if (this.ctx) {
      await this.ctx.close().catch(() => {});
      this.ctx = null;
    }
  }

  private async createStretchNode(
    ctx: AudioContext,
    channel: MixerChannelName,
    buf: AudioBuffer
  ): Promise<StretchNode> {
    const mod = await import('signalsmith-stretch');
    const SignalsmithStretch = mod.default;

    // MUST keep numberOfInputs: 1 (SignalsmithStretch default) so inputList[0] is []
    // rather than undefined inside WasmProcessor.process() when inactive.
    const node = await SignalsmithStretch(ctx, {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [2],
    });
    node.onprocessorerror = () => {
      void this.fallbackToWebAudioOnError();
    };
    node.connect(this.stemGains[channel]!);

    const ch0 = buf.getChannelData(0);
    const ch1 = buf.numberOfChannels > 1 ? buf.getChannelData(1) : ch0;
    await node.addBuffers([new Float32Array(ch0), new Float32Array(ch1)]);
    return node;
  }

  private async fallbackToWebAudioOnError(): Promise<void> {
    if (this.backend !== 'signalsmith-stretch') return;
    const wasPlaying = this.isPlaying;
    const curPos = this.getCurrentTime();
    this.backend = 'web-audio-fallback';

    for (const ch of MIXER_CHANNELS) {
      const node = this.stretchNodes[ch];
      if (node) {
        try {
          node.disconnect();
        } catch {
          // ignore
        }
      }
    }
    this.stretchNodes = {};

    if (wasPlaying && this.ctx) {
      const startAt = this.ctx.currentTime + 0.02;
      this.anchorInputSec = curPos;
      this.anchorCtxTime = startAt;
      this.stopFallbackSources();
      this.startFallbackSources(startAt, curPos);
    }
  }

  private applyGains(): void {
    const activeChannels = MIXER_CHANNELS.filter((ch) => ch !== 'ai_vocals' || Boolean(this.buffers.ai_vocals));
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

  private async syncPitchTempoLive(): Promise<void> {
    if (!this.ctx || !this.isPlaying) return;

    if (this.backend === 'signalsmith-stretch') {
      const now = this.ctx.currentTime;
      const curPos = this.getCurrentTime();
      this.anchorInputSec = curPos;
      this.anchorCtxTime = now;

      await Promise.all(
        MIXER_CHANNELS.map((ch) => {
          const node = this.stretchNodes[ch];
          if (!node) return Promise.resolve();
          const semi = ch === 'drums' && this.lockDrumsPitch ? 0 : this.pitchSemitones;
          return node.schedule({
            output: now,
            active: true,
            input: curPos,
            rate: this.tempoRate,
            semitones: semi,
          });
        })
      );
    } else {
      for (const ch of MIXER_CHANNELS) {
        const src = this.fallbackSources[ch];
        if (!src) continue;
        src.playbackRate.value = this.tempoRate;
        const semi = ch === 'drums' && this.lockDrumsPitch ? 0 : this.pitchSemitones;
        src.detune.value = semi * 100;
      }
    }
  }

  private startFallbackSources(when: number, offsetSec: number): void {
    if (!this.ctx) return;
    for (const ch of MIXER_CHANNELS) {
      const buf = this.buffers[ch];
      const gain = this.stemGains[ch];
      if (!buf || !gain) continue;

      const src = this.ctx.createBufferSource();
      src.buffer = buf;
      src.playbackRate.value = this.tempoRate;
      const semi = ch === 'drums' && this.lockDrumsPitch ? 0 : this.pitchSemitones;
      src.detune.value = semi * 100;
      src.connect(gain);
      src.start(when, Math.min(offsetSec, Math.max(0, buf.duration - 0.02)));
      this.fallbackSources[ch] = src;
    }
  }

  private stopFallbackSources(): void {
    for (const ch of MIXER_CHANNELS) {
      const src = this.fallbackSources[ch];
      if (src) {
        try {
          src.stop();
          src.disconnect();
        } catch {
          // ignore
        }
      }
    }
    this.fallbackSources = {};
  }

  private async stopInternal(): Promise<void> {
    this.isPlaying = false;
    this.stopEndedWatcher();
    this.stopFallbackSources();
    if (this.ctx) {
      const now = this.ctx.currentTime;
      await Promise.all(
        MIXER_CHANNELS.map((ch) => {
          const node = this.stretchNodes[ch];
          if (!node) return Promise.resolve();
          return node.schedule({ output: now, active: false }).catch(() => {});
        })
      );
    }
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
}
