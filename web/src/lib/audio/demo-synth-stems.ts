import type { StemName, SyncedLine } from '../types';

export interface DemoStemsPack {
  buffers: Record<StemName, AudioBuffer>;
  durationSec: number;
  title: string;
  artist: string;
  lyrics: SyncedLine[];
}

function midiToHz(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

/**
 * Synthesizes a 24-second musical 4-stem demo track in Web Audio (120 BPM, C major progression)
 * so the Host Tablet can immediately verify all 4 JBL BandBox Trio sliders (Vocals, Guitar, Drums,
 * Others 0-100%), Pitch ±6 semitones, Tempo 0.75x-1.25x, Lock Drums Pitch, and Karaoke Lyrics Sweep.
 */
export function createDemoFourStems(audioCtx: AudioContext): DemoStemsPack {
  const sampleRate = audioCtx.sampleRate;
  const bpm = 120;
  const beatSec = 60 / bpm; // 0.5s per beat
  const totalBeats = 48; // 24 seconds
  const durationSec = totalBeats * beatSec;
  const length = Math.floor(sampleRate * durationSec);

  const vocals = audioCtx.createBuffer(2, length, sampleRate);
  const guitar = audioCtx.createBuffer(2, length, sampleRate);
  const drums = audioCtx.createBuffer(2, length, sampleRate);
  const others = audioCtx.createBuffer(2, length, sampleRate);

  const vL = vocals.getChannelData(0);
  const vR = vocals.getChannelData(1);
  const gL = guitar.getChannelData(0);
  const gR = guitar.getChannelData(1);
  const dL = drums.getChannelData(0);
  const dR = drums.getChannelData(1);
  const oL = others.getChannelData(0);
  const oR = others.getChannelData(1);

  // 4-bar chord progression repeated 3 times: C - G - Am - F
  const chords = [
    { root: 48, notes: [60, 64, 67, 72] }, // C
    { root: 43, notes: [55, 59, 62, 67] }, // G
    { root: 45, notes: [57, 60, 64, 69] }, // Am
    { root: 41, notes: [53, 57, 60, 65] }, // F
  ];

  // Vocal lead melody (startBeat, durationBeats, midiNote)
  const melody: Array<[number, number, number]> = [
    [2, 1.5, 72], [3.5, 0.5, 74], [4, 2, 76], [6, 1.5, 74],
    [8, 1.5, 71], [9.5, 0.5, 72], [10, 2, 74], [12, 1.5, 72],
    [14, 1.5, 69], [15.5, 0.5, 72], [16, 2, 76], [18, 1.5, 74],
    [20, 1.5, 72], [21.5, 0.5, 74], [22, 2, 72],
    [26, 1.5, 76], [27.5, 0.5, 77], [28, 2, 79], [30, 1.5, 76],
    [32, 1.5, 74], [33.5, 0.5, 76], [34, 2, 74], [36, 1.5, 72],
    [38, 1.5, 69], [39.5, 0.5, 72], [40, 2, 74], [42, 3, 72],
  ];

  // 1. Render Vocals (warm formant-rich lead tone with gentle vibrato)
  for (const [startBeat, durBeats, midi] of melody) {
    const startIdx = Math.floor(startBeat * beatSec * sampleRate);
    const noteLen = Math.floor(durBeats * beatSec * sampleRate);
    const freq = midiToHz(midi);
    for (let i = 0; i < noteLen && startIdx + i < length; i++) {
      const t = i / sampleRate;
      const env = Math.min(1, i / (0.04 * sampleRate)) * Math.min(1, (noteLen - i) / (0.08 * sampleRate));
      const vib = 1 + 0.004 * Math.sin(2 * Math.PI * 5.2 * t);
      const wave =
        0.55 * Math.sin(2 * Math.PI * freq * vib * t) +
        0.25 * Math.sin(2 * Math.PI * freq * 2 * vib * t) +
        0.12 * Math.sin(2 * Math.PI * freq * 3 * vib * t);
      const val = wave * env * 0.32;
      vL[startIdx + i] += val;
      vR[startIdx + i] += val;
    }
  }

  // 2. Render Guitar (plucked acoustic-style eighth-note arpeggio panned slightly wide)
  for (let step = 0; step < totalBeats * 2; step++) {
    const bar = Math.floor(step / 8);
    const chord = chords[bar % chords.length];
    const midi = chord.notes[step % chord.notes.length];
    const freq = midiToHz(midi);
    const startIdx = Math.floor(step * (beatSec / 2) * sampleRate);
    const pluckLen = Math.floor(0.45 * sampleRate);
    const pan = step % 2 === 0 ? 0.65 : 0.35;
    for (let i = 0; i < pluckLen && startIdx + i < length; i++) {
      const t = i / sampleRate;
      const env = Math.exp(-t * 7.5) * Math.min(1, i / (0.004 * sampleRate));
      const wave =
        0.6 * Math.sin(2 * Math.PI * freq * t) +
        0.3 * Math.sin(2 * Math.PI * freq * 2 * t) +
        0.15 * Math.sin(2 * Math.PI * freq * 3 * t);
      const val = wave * env * 0.24;
      gL[startIdx + i] += val * pan;
      gR[startIdx + i] += val * (1 - pan);
    }
  }

  // 3. Render Drums (Kick on 1 & 3, Snare on 2 & 4, Crisp Hi-Hat on eighth notes)
  let rng = 1337;
  const nextNoise = () => {
    rng = (rng * 16807) % 2147483647;
    return (rng / 2147483647) * 2 - 1;
  };

  for (let beat = 0; beat < totalBeats; beat++) {
    const startIdx = Math.floor(beat * beatSec * sampleRate);
    const beatInBar = beat % 4;

    if (beatInBar === 0 || beatInBar === 2) {
      // Kick drum pitch drop 135Hz -> 46Hz
      const kickLen = Math.floor(0.22 * sampleRate);
      for (let i = 0; i < kickLen && startIdx + i < length; i++) {
        const t = i / sampleRate;
        const f = 46 + 90 * Math.exp(-t * 28);
        const val = Math.sin(2 * Math.PI * f * t) * Math.exp(-t * 14) * 0.55;
        dL[startIdx + i] += val;
        dR[startIdx + i] += val;
      }
    } else {
      // Snare body + noise snap
      const snareLen = Math.floor(0.18 * sampleRate);
      for (let i = 0; i < snareLen && startIdx + i < length; i++) {
        const t = i / sampleRate;
        const body = Math.sin(2 * Math.PI * 190 * t) * Math.exp(-t * 22);
        const snap = nextNoise() * Math.exp(-t * 26);
        const val = (0.35 * body + 0.45 * snap) * 0.42;
        dL[startIdx + i] += val;
        dR[startIdx + i] += val;
      }
    }

    // Eighth-note hi-hats
    for (let sub = 0; sub < 2; sub++) {
      const hhStart = startIdx + Math.floor(sub * (beatSec / 2) * sampleRate);
      const hhLen = Math.floor(0.05 * sampleRate);
      for (let i = 0; i < hhLen && hhStart + i < length; i++) {
        const t = i / sampleRate;
        const val = nextNoise() * Math.exp(-t * 85) * 0.14;
        dL[hhStart + i] += val * 0.45;
        dR[hhStart + i] += val * 0.55;
      }
    }
  }

  // 4. Render Others (Deep Bass + Warm Synth Pad)
  for (let bar = 0; bar < totalBeats / 4; bar++) {
    const chord = chords[bar % chords.length];
    const barStart = Math.floor(bar * 4 * beatSec * sampleRate);
    const barLen = Math.floor(4 * beatSec * sampleRate);
    const bassFreq = midiToHz(chord.root);
    const padFreqs = chord.notes.slice(0, 3).map(midiToHz);

    for (let i = 0; i < barLen && barStart + i < length; i++) {
      const t = i / sampleRate;
      const env = Math.min(1, i / (0.08 * sampleRate)) * Math.min(1, (barLen - i) / (0.12 * sampleRate));
      const bass = (0.7 * Math.sin(2 * Math.PI * bassFreq * t) + 0.25 * Math.sin(2 * Math.PI * bassFreq * 2 * t)) * 0.26;
      let pad = 0;
      for (const pf of padFreqs) {
        pad += Math.sin(2 * Math.PI * pf * t) * 0.055;
      }
      const val = (bass + pad) * env;
      oL[barStart + i] += val;
      oR[barStart + i] += val;
    }
  }

  const lyrics: SyncedLine[] = [
    {
      start: 1.0,
      end: 4.0,
      text: 'ทดสอบแยกเสียงสี่แทร็ก แบบ JBL BandBox Trio',
      words: [
        { start: 1.0, end: 1.7, text: 'ทดสอบ' },
        { start: 1.7, end: 2.3, text: 'แยกเสียง' },
        { start: 2.3, end: 2.9, text: 'สี่แทร็ก' },
        { start: 2.9, end: 3.4, text: 'แบบ' },
        { start: 3.4, end: 4.0, text: 'JBL BandBox Trio' },
      ],
    },
    {
      start: 4.0,
      end: 7.5,
      text: 'ลองลดเสียงร้อง Vocals ลงศูนย์ แล้วร้องไปพร้อมดนตรี',
      words: [
        { start: 4.0, end: 4.6, text: 'ลองลด' },
        { start: 4.6, end: 5.4, text: 'เสียงร้อง Vocals' },
        { start: 5.4, end: 6.1, text: 'ลงศูนย์' },
        { start: 6.1, end: 7.5, text: 'แล้วร้องไปพร้อมดนตรี' },
      ],
    },
    {
      start: 7.5,
      end: 11.5,
      text: 'ปรับกีตาร์ กลอง และ Others ได้อิสระ 0 ถึง 100 เปอร์เซ็นต์',
      words: [
        { start: 7.5, end: 8.3, text: 'ปรับกีตาร์' },
        { start: 8.3, end: 9.0, text: 'กลอง' },
        { start: 9.0, end: 9.8, text: 'และ Others' },
        { start: 9.8, end: 11.5, text: 'ได้อิสระ 0 ถึง 100 เปอร์เซ็นต์' },
      ],
    },
    {
      start: 12.5,
      end: 16.5,
      text: 'เปลี่ยนคีย์ Pitch ขึ้นลง ±6 Semitones โดยจังหวะไม่เพี้ยน',
      words: [
        { start: 12.5, end: 13.4, text: 'เปลี่ยนคีย์ Pitch' },
        { start: 13.4, end: 14.3, text: 'ขึ้นลง' },
        { start: 14.3, end: 15.2, text: '±6 Semitones' },
        { start: 15.2, end: 16.5, text: 'โดยจังหวะไม่เพี้ยน' },
      ],
    },
    {
      start: 16.5,
      end: 20.5,
      text: 'เก็บไฟล์ FLAC บน Google Drive 5TB แคชลง Tablet ไว้ร้องซ้ำ',
      words: [
        { start: 16.5, end: 17.5, text: 'เก็บไฟล์ FLAC' },
        { start: 17.5, end: 18.7, text: 'บน Google Drive 5TB' },
        { start: 18.7, end: 20.5, text: 'แคชลง Tablet ไว้ร้องซ้ำ' },
      ],
    },
    {
      start: 20.5,
      end: 24.0,
      text: 'พร้อมปาร์ตี้คาราโอเกะกับเพื่อนทุกที่ ทุกเวลา!',
      words: [
        { start: 20.5, end: 21.6, text: 'พร้อมปาร์ตี้' },
        { start: 21.6, end: 22.8, text: 'คาราโอเกะกับเพื่อน' },
        { start: 22.8, end: 24.0, text: 'ทุกที่ ทุกเวลา!' },
      ],
    },
  ];

  return {
    buffers: { vocals, guitar, drums, others },
    durationSec,
    title: 'BandBox 4-Stem Interactive Soundcheck',
    artist: 'Built-in Demo Studio',
    lyrics,
  };
}
