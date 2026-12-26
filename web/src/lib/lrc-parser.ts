import type { SyncedLine, SyncedWord } from './types';
import { measureVisualWidth, type BalancedTextLine } from './lyric-line-wrap';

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

interface WordLayout {
  totalW: number;
  startW: number[];
  endW: number[];
}

const wordLayoutCache = new WeakMap<SyncedLine, WordLayout | null>();

/** Maps each timed word onto its visual-width span inside the displayed line text. */
function getWordLayout(line: SyncedLine): WordLayout | null {
  if (wordLayoutCache.has(line)) return wordLayoutCache.get(line) ?? null;
  const text = line.text.trim().replace(/\s+/g, ' ');
  const totalW = measureVisualWidth(text);
  let layout: WordLayout | null = totalW > 0 ? { totalW, startW: [], endW: [] } : null;
  let cursor = 0;
  for (const w of line.words) {
    if (!layout) break;
    const needle = w.text.trim();
    const pos = needle ? text.indexOf(needle, cursor) : -1;
    if (pos < 0) {
      layout = null;
      break;
    }
    layout.startW.push(measureVisualWidth(text.slice(0, pos)));
    layout.endW.push(measureVisualWidth(text.slice(0, pos + needle.length)));
    cursor = pos + needle.length;
  }
  wordLayoutCache.set(line, layout);
  return layout;
}

/**
 * Karaoke wipe position (0..1, in visual width) driven by per-word sung timings, so the
 * orange fill pauses on held notes / melisma and jumps with the singer instead of sweeping
 * linearly across the whole line. Returns null when words can't be mapped onto the text.
 */
export function computeWordDrivenProgress(line: SyncedLine, t: number): number | null {
  const layout = getWordLayout(line);
  if (!layout || line.words.length === 0) return null;
  let idx = -1;
  for (let i = 0; i < line.words.length; i++) {
    if (t >= line.words[i].start) idx = i;
    else break;
  }
  if (idx < 0) return 0;
  const w = line.words[idx];
  const frac = Math.max(0, Math.min(1, (t - w.start) / Math.max(0.04, w.end - w.start)));
  const pos = layout.startW[idx] + frac * (layout.endW[idx] - layout.startW[idx]);
  const isLast = idx === line.words.length - 1;
  return Math.max(0, Math.min(1, isLast && frac >= 1 ? 1 : pos / layout.totalW));
}

interface RowWordSpan {
  wordIdx: number;
  startW: number;
  endW: number;
}

interface CachedRowMap {
  perRow: RowWordSpan[][];
  rowTotalW: number[];
}

const rowMapCache = new WeakMap<SyncedLine, Map<string, CachedRowMap | null>>();

function getRowWordMap(line: SyncedLine, rows: BalancedTextLine[]): CachedRowMap | null {
  if (line.words.length === 0 || rows.length === 0) return null;
  const sig = rows.map((r) => r.text).join('\n');
  let bySig = rowMapCache.get(line);
  if (!bySig) {
    bySig = new Map();
    rowMapCache.set(line, bySig);
  }
  if (bySig.has(sig)) return bySig.get(sig) ?? null;

  const perRow: RowWordSpan[][] = rows.map(() => []);
  const rowTotalW = rows.map((r) => Math.max(0.001, measureVisualWidth(r.text)));
  let rowIdx = 0;
  let charCursor = 0;
  let valid = true;

  for (let wi = 0; wi < line.words.length; wi++) {
    const needle = (line.words[wi].text || '').trim();
    if (!needle) continue;

    while (rowIdx < rows.length && charCursor >= rows[rowIdx].text.length) {
      rowIdx += 1;
      charCursor = 0;
    }
    if (rowIdx >= rows.length) {
      valid = false;
      break;
    }

    let pos = rows[rowIdx].text.indexOf(needle, charCursor);
    if (pos < 0 && rowIdx + 1 < rows.length) {
      const nextPos = rows[rowIdx + 1].text.indexOf(needle, 0);
      if (nextPos >= 0) {
        rowIdx += 1;
        charCursor = 0;
        pos = nextPos;
      }
    }
    if (pos < 0) {
      valid = false;
      break;
    }

    const rowText = rows[rowIdx].text;
    perRow[rowIdx].push({
      wordIdx: wi,
      startW: measureVisualWidth(rowText.slice(0, pos)),
      endW: measureVisualWidth(rowText.slice(0, pos + needle.length)),
    });
    charCursor = pos + needle.length;
  }

  const result = valid ? { perRow, rowTotalW } : null;
  bySig.set(sig, result);
  return result;
}

/**
 * Computes exact 0..100 orange karaoke wipe percentages for each wrapped visual row.
 * Uses per-word/syllable vocal timings when available so the wipe pauses cleanly during
 * mid-line breaths and stretches smoothly through held notes/melisma without pixel drift
 * across wrapped lines. Falls back to linear `lineProgress` when `line.words` is empty.
 */
export function computeRowWipePercents(
  line: SyncedLine,
  rows: BalancedTextLine[],
  currentTimeSec: number,
  offsetMs = 0,
  fallbackLineProgress?: number
): number[] {
  if (rows.length === 0) return [];
  const t = currentTimeSec + offsetMs / 1000;
  const map = getRowWordMap(line, rows);

  if (map) {
    return rows.map((_, rIdx) => {
      const spans = map.perRow[rIdx];
      const totalW = map.rowTotalW[rIdx];
      if (spans.length === 0) {
        for (let k = rIdx + 1; k < rows.length; k++) {
          if (map.perRow[k].length > 0) {
            return t >= line.words[map.perRow[k][0].wordIdx].start ? 100 : 0;
          }
        }
        return t >= line.end ? 100 : 0;
      }

      let activeIdx = -1;
      for (let i = 0; i < spans.length; i++) {
        if (t >= line.words[spans[i].wordIdx].start) {
          activeIdx = i;
        } else {
          break;
        }
      }
      if (activeIdx < 0) return 0;

      const span = spans[activeIdx];
      const w = line.words[span.wordIdx];
      if (t >= w.end) {
        if (activeIdx === spans.length - 1) return 100;
        return Math.max(0, Math.min(100, (span.endW / totalW) * 100));
      }
      const frac = Math.max(0, Math.min(1, (t - w.start) / Math.max(0.04, w.end - w.start)));
      const posW = span.startW + frac * (span.endW - span.startW);
      return Math.max(0, Math.min(100, (posW / totalW) * 100));
    });
  }

  const lin =
    typeof fallbackLineProgress === 'number'
      ? fallbackLineProgress
      : Math.max(0, Math.min(1, (t - line.start) / Math.max(0.2, line.end - line.start)));
  return rows.map((row) => {
    const span = Math.max(0.001, row.endRatio - row.startRatio);
    return Math.max(0, Math.min(100, ((lin - row.startRatio) / span) * 100));
  });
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
  const linearProgress = Math.max(0, Math.min(1, (t - line.start) / span));
  const wordProgress = line.words.length > 0 ? computeWordDrivenProgress(line, t) : null;
  const lineProgress = wordProgress ?? linearProgress;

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
