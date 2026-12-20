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

  export interface StretchNode extends AudioWorkletNode {
    inputTime: number;
    addBuffers(channels: Float32Array[], transfer?: Transferable[]): Promise<number>;
    dropBuffers(toSeconds?: number): Promise<void>;
    schedule(options: StretchScheduleOptions): Promise<void>;
    start(when?: number | StretchScheduleOptions): Promise<void>;
    stop(when?: number): Promise<void>;
    setUpdateInterval(seconds: number, callback: (inputTime: number) => void): Promise<void>;
  }

  export default function SignalsmithStretch(
    audioContext: AudioContext,
    options?: AudioWorkletNodeOptions
  ): Promise<StretchNode>;
}
