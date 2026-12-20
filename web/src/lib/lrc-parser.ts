import type { SyncedLine, SyncedWord } from './types';

const LRC_LINE_RE = /^\[(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?\]\s*(.*)$/;
const WORD_TAG_RE = /<(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?>\s*([^<]+)/g;

function timestampToSec(min: string, sec: string, frac?: string): number {
  const ms = frac ? Number(frac.padEnd(3, '0').slice(0, 3)) / 1000 : 0;
  return Number(min) * 60 + Number(sec) + ms;
}

export function parseLrc(lrcText: string): SyncedLine[] {
  const lines: SyncedLine[] = [];

  for (const raw of lrcText.split(/\r?\n/)) {
    const match = raw.trim().match(LRC_LINE_RE);
    if (!match) continue;

    const start = timestampToSec(match[1], match[2], match[3]);
    const body = match[4].trim();
    if (!body) continue;

    const words: SyncedWord[] = [];
    WORD_TAG_RE.lastIndex = 0;
    let wm: RegExpExecArray | null;
    const parts: string[] = [];

    while ((wm = WORD_TAG_RE.exec(body)) !== null) {
      const wStart = timestampToSec(wm[1], wm[2], wm[3]);
      const wText = wm[4].trim();
      if (!wText) continue;
      parts.push(wText);
      words.push({ start: wStart, end: wStart + 0.45, text: wText });
    }

    for (let i = 0; i < words.length - 1; i++) {
      words[i].end = Math.max(words[i].start + 0.05, words[i + 1].start);
    }

    lines.push({
      start,
      end: start + 4,
      text: parts.length > 0 ? parts.join(' ') : body,
      words,
    });
  }

  lines.sort((a, b) => a.start - b.start);
  for (let i = 0; i < lines.length - 1; i++) {
    const gap = lines[i + 1].start - lines[i].start;
    if (gap > 9.0) {
      const estDur = Math.max(3.5, Math.min(8.5, lines[i].text.length * 0.22));
      lines[i].end = Math.min(lines[i + 1].start, lines[i].start + estDur);
    } else {
      lines[i].end = Math.max(lines[i].start + 0.3, lines[i + 1].start);
    }
    if (lines[i].words.length > 0) {
      const lastWord = lines[i].words[lines[i].words.length - 1];
      lastWord.end = Math.max(lastWord.start + 0.15, lines[i].end);
    }
  }

  return lines;
}

export interface ActiveLyricState {
  activeIndex: number;
  line: SyncedLine | null;
  nextLine: SyncedLine | null;
  lineProgress: number; // 0..1
  activeWordIndex: number;
  isInstrumentalBreak: boolean;
  nextLineStartsInSec: number | null;
}

export function findActiveLyric(
  lines: SyncedLine[],
  currentTimeSec: number,
  offsetMs = 0
): ActiveLyricState {
  if (lines.length === 0) {
    return {
      activeIndex: -1,
      line: null,
      nextLine: null,
      lineProgress: 0,
      activeWordIndex: -1,
      isInstrumentalBreak: false,
      nextLineStartsInSec: null,
    };
  }

  const t = currentTimeSec + offsetMs / 1000;
  if (t < lines[0].start) {
    return {
      activeIndex: -1,
      line: null,
      nextLine: lines[0],
      lineProgress: 0,
      activeWordIndex: -1,
      isInstrumentalBreak: false,
      nextLineStartsInSec: Math.max(0, lines[0].start - t),
    };
  }

  // Binary search for the latest line where line.start <= t
  let lo = 0;
  let hi = lines.length - 1;
  let idx = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lines[mid].start <= t) {
      idx = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  const line = lines[idx];
  const nextLine = idx + 1 < lines.length ? lines[idx + 1] : null;
  const nextLineStartsInSec = nextLine ? Math.max(0, nextLine.start - t) : null;

  // Detect instrumental solo / interlude once the vocalist has finished singing the current line
  if (t > line.end + 0.35) {
    if (nextLine && nextLine.start - line.end >= 1.8) {
      return {
        activeIndex: idx,
        line: null,
        nextLine,
        lineProgress: 1,
        activeWordIndex: -1,
        isInstrumentalBreak: true,
        nextLineStartsInSec,
      };
    }
    if (!nextLine && t > line.end + 1.5) {
      return {
        activeIndex: idx,
        line: null,
        nextLine: null,
        lineProgress: 1,
        activeWordIndex: -1,
        isInstrumentalBreak: true,
        nextLineStartsInSec: null,
      };
    }
  }

  const span = Math.max(0.2, line.end - line.start);
  const lineProgress = Math.max(0, Math.min(1, (t - line.start) / span));

  let activeWordIndex = -1;
  if (line.words.length > 0) {
    for (let i = 0; i < line.words.length; i++) {
      if (t >= line.words[i].start) {
        activeWordIndex = i;
      } else {
        break;
      }
    }
  }

  return {
    activeIndex: idx,
    line,
    nextLine,
    lineProgress,
    activeWordIndex,
    isInstrumentalBreak: false,
    nextLineStartsInSec,
  };
}
