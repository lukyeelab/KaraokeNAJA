declare module 'signalsmith-stretch' {
  export interface StretchScheduleOptions {
    output?: number;
    active?: boolean;
    input?: number;
    rate?: number;
    semitones?: number;
    tonalityHz?: number;
    formantSemitones?: number;
    formantCompensation?: boolean;
    loopStart?: number;
    loopEnd?: number;
  }

  export interface StretchConfigureOptions {
    preset?: 'default' | 'cheaper';
    blockMs?: number;
    intervalMs?: number;
    splitComputation?: boolean;
  }

  export interface StretchNode extends AudioWorkletNode {
    inputTime: number;
    outputTime?: number;
    configure(options: StretchConfigureOptions): Promise<void>;
    latency(): Promise<number>;
    addBuffers(channels: Float32Array[], transfer?: Transferable[]): Promise<number>;
    dropBuffers(toSeconds?: number): Promise<void>;
    schedule(options: StretchScheduleOptions): Promise<void>;
    start(when?: number | StretchScheduleOptions): Promise<void>;
    stop(when?: number): Promise<void>;
    setUpdateInterval(seconds: number, callback: (inputTime: number) => void): Promise<void>;
    setUpdateHandler?: (callback: (inputTime: number) => void) => void;
  }

  export default function SignalsmithStretch(
    audioContext: AudioContext,
    options?: AudioWorkletNodeOptions
  ): Promise<StretchNode>;
}
