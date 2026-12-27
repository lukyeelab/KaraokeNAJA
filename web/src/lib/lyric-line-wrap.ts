import type { SyncedWord } from './types';

const THAI_SCRIPT_RE = /[\u0E00-\u0E7F]/;
const THAI_COMBINING_RE = /[\u0E31\u0E34-\u0E3A\u0E47-\u0E4E]/;
const CJK_WIDE_RE = /[\u3000-\u9FFF\uAC00-\uD7AF]/;
const NARROW_CHAR_RE = /[ilItjfr'’.,!:;|()[\]]/;
const TRAILING_PUNCT_RE = /^[.,!?;:…)"”'’\]]+$/;
const LEADING_PUNCT_RE = /^[("“'‘\[]+$/;
const APOSTROPHE_RE = /^['’]$/;
const PHRASE_BREAK_END_RE = /[,;—–\-…!?]$/;

interface SegmenterLike {
  segment(input: string): Iterable<{ segment: string; isWordLike?: boolean }>;
}

interface IntlWithSegmenter {
  Segmenter?: new (
    locales?: string | string[],
    options?: { granularity?: 'grapheme' | 'word' | 'sentence' }
  ) => SegmenterLike;
}

let cachedThaiSegmenter: SegmenterLike | null | undefined;

function getThaiSegmenter(): SegmenterLike | null {
  if (cachedThaiSegmenter !== undefined) return cachedThaiSegmenter;
  try {
    const Seg = (Intl as unknown as IntlWithSegmenter).Segmenter;
    cachedThaiSegmenter = Seg ? new Seg('th', { granularity: 'word' }) : null;
  } catch {
    cachedThaiSegmenter = null;
  }
  return cachedThaiSegmenter;
}

export function hasThaiScript(text: string): boolean {
  return THAI_SCRIPT_RE.test(text);
}

export function isThaiCombiningMark(ch: string): boolean {
  return ch.length > 0 && THAI_COMBINING_RE.test(ch[0]);
}

/**
 * Estimates visual advance width in normalized character units so Thai combining
 * tone marks / above-below vowels don't inflate line length estimates.
 */
export function measureVisualWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    if (THAI_COMBINING_RE.test(ch)) {
      width += 0;
    } else if (CJK_WIDE_RE.test(ch)) {
      width += 1.65;
    } else if (THAI_SCRIPT_RE.test(ch)) {
      width += 0.92;
    } else if (ch === ' ') {
      width += 0.52;
    } else if (NARROW_CHAR_RE.test(ch)) {
      width += 0.55;
    } else if (ch >= 'A' && ch <= 'Z') {
      width += 1.12;
    } else {
      width += 0.94;
    }
  }
  return width;
}

/**
 * Decides whether a space should be placed between two adjacent lyric tokens.
 * Prevents artificial English gaps between adjacent Thai/CJK word tokens.
 */
export function shouldInsertSpaceBetween(prevText: string, nextText: string): boolean {
  if (!prevText || !nextText) return false;
  if (/\s$/.test(prevText) || /^\s/.test(nextText)) return false;
  const lastChar = Array.from(prevText).pop() || '';
  const firstChar = Array.from(nextText)[0] || '';
  const prevThaiOrCjk = THAI_SCRIPT_RE.test(lastChar) || CJK_WIDE_RE.test(lastChar);
  const nextThaiOrCjk = THAI_SCRIPT_RE.test(firstChar) || CJK_WIDE_RE.test(firstChar);
  if (prevThaiOrCjk && nextThaiOrCjk) return false;
  return true;
}

interface AtomicToken {
  text: string;
  width: number;
  precededBySpace: boolean;
  naturalBreakAfter: boolean;
}

/**
 * Segments a lyric line into atomic words that must never be split mid-word.
 * Uses native Intl.Segmenter('th', { granularity: 'word' }) for Thai & English,
 * keeping contractions ("won't", "I'm") and attached punctuation glued together.
 */
export function tokenizeLyricText(rawText: string): AtomicToken[] {
  const clean = rawText.trim().replace(/\s+/g, ' ');
  if (!clean) return [];

  const rawPieces: string[] = [];
  const seg = getThaiSegmenter();
  if (seg) {
    for (const part of seg.segment(clean)) {
      if (part.segment) rawPieces.push(part.segment);
    }
  } else {
    const matches = clean.match(/\s+|\S+/g);
    if (matches) rawPieces.push(...matches);
  }

  // Glue contractions (won + ' + t -> won't), trailing punctuation, and leading open quotes
  const tokens: AtomicToken[] = [];
  let pendingSpace = false;
  let pendingLeading = '';

  for (let i = 0; i < rawPieces.length; i++) {
    const piece = rawPieces[i];
    if (/^\s+$/.test(piece)) {
      pendingSpace = true;
      if (tokens.length > 0) {
        tokens[tokens.length - 1].naturalBreakAfter = true;
      }
      continue;
    }

    // Handle English contractions like won + ' + t
    if (
      APOSTROPHE_RE.test(piece) &&
      !pendingSpace &&
      tokens.length > 0 &&
      i + 1 < rawPieces.length &&
      !/^\s+$/.test(rawPieces[i + 1]) &&
      /^[a-zA-Z]+$/.test(rawPieces[i + 1])
    ) {
      const merged = `${tokens[tokens.length - 1].text}${piece}${rawPieces[i + 1]}`;
      tokens[tokens.length - 1].text = merged;
      tokens[tokens.length - 1].width = measureVisualWidth(merged);
      i += 1;
      continue;
    }

    // Attach trailing punctuation (or stray combining mark) to preceding token
    if (
      (TRAILING_PUNCT_RE.test(piece) || isThaiCombiningMark(piece)) &&
      !pendingSpace &&
      tokens.length > 0
    ) {
      const merged = `${tokens[tokens.length - 1].text}${piece}`;
      tokens[tokens.length - 1].text = merged;
      tokens[tokens.length - 1].width = measureVisualWidth(merged);
      if (PHRASE_BREAK_END_RE.test(piece)) {
        tokens[tokens.length - 1].naturalBreakAfter = true;
      }
      continue;
    }

    // Hold leading open quote / paren so it glues onto next word
    if (LEADING_PUNCT_RE.test(piece) && i + 1 < rawPieces.length && !/^\s+$/.test(rawPieces[i + 1])) {
      pendingLeading += piece;
      continue;
    }

    const finalText = pendingLeading ? `${pendingLeading}${piece}` : piece;
    pendingLeading = '';
    tokens.push({
      text: finalText,
      width: measureVisualWidth(finalText),
      precededBySpace: pendingSpace && tokens.length > 0,
      naturalBreakAfter: PHRASE_BREAK_END_RE.test(finalText),
    });
    pendingSpace = false;
  }

  if (pendingLeading) {
    if (tokens.length > 0) {
      tokens[tokens.length - 1].text += pendingLeading;
      tokens[tokens.length - 1].width = measureVisualWidth(tokens[tokens.length - 1].text);
    } else {
      tokens.push({
        text: pendingLeading,
        width: measureVisualWidth(pendingLeading),
        precededBySpace: false,
        naturalBreakAfter: false,
      });
    }
  }

  return tokens;
}

function joinAtomicRange(tokens: AtomicToken[], start: number, end: number): string {
  let out = '';
  for (let i = start; i < end; i++) {
    if (i > start && tokens[i].precededBySpace) {
      out += ' ';
    }
    out += tokens[i].text;
  }
  return out;
}

export interface BalancedTextLine {
  text: string;
  startRatio: number;
  endRatio: number;
  isThai: boolean;
}

function scoreSplitWidths(
  widths: number[],
  tokenCounts: number[],
  maxUnitsPerLine: number,
  breakBonuses: number
): number {
  const total = widths.reduce((a, b) => a + b, 0);
  const avg = total / Math.max(1, widths.length);
  const maxW = Math.max(...widths);
  const minW = Math.min(...widths);

  let score = (maxW - minW) * 1.4 - breakBonuses;

  for (let i = 0; i < widths.length; i++) {
    const w = widths[i];
    const cnt = tokenCounts[i];
    // Strongly penalize lonely 1-word orphans (e.g., "days" or a stray Thai particle)
    if (cnt === 1 && w < Math.max(7.5, avg * 0.52)) {
      score += 45;
    } else if (w < avg * 0.42) {
      score += 24;
    }
    // Penalize lines overflowing the target line budget
    if (w > maxUnitsPerLine * 1.12) {
      score += (w - maxUnitsPerLine * 1.12) * 14;
    }
  }

  return score;
}

const SPLIT_CACHE_MAX = 256;
const splitBalancedCache = new Map<string, BalancedTextLine[]>();

/**
 * Splits a single karaoke lyric string into 1, 2, or 3 visually balanced lines
 * without mid-word breaks (Thai or English) and without lonely orphan words.
 * Also provides sequential [startRatio, endRatio] ranges so karaoke color wipe
 * sweeps Line 1 completely before starting Line 2.
 */
export function splitBalancedLyricLines(
  rawText: string,
  maxUnitsPerLine = 30
): BalancedTextLine[] {
  const clean = rawText.trim().replace(/\s+/g, ' ');
  if (!clean) return [];

  const cacheKey = `${maxUnitsPerLine}|${clean}`;
  const cached = splitBalancedCache.get(cacheKey);
  if (cached) {
    // Promote entry in LRU order
    splitBalancedCache.delete(cacheKey);
    splitBalancedCache.set(cacheKey, cached);
    return cached;
  }

  const storeResult = (result: BalancedTextLine[]): BalancedTextLine[] => {
    if (splitBalancedCache.size >= SPLIT_CACHE_MAX) {
      const oldestKey = splitBalancedCache.keys().next().value;
      if (oldestKey !== undefined) {
        splitBalancedCache.delete(oldestKey);
      }
    }
    splitBalancedCache.set(cacheKey, result);
    return result;
  };

  const isThai = hasThaiScript(clean);
  const totalWidth = measureVisualWidth(clean);
  if (totalWidth <= maxUnitsPerLine) {
    return storeResult([{ text: clean, startRatio: 0, endRatio: 1, isThai }]);
  }

  const tokens = tokenizeLyricText(clean);
  if (tokens.length <= 1) {
    return storeResult([{ text: clean, startRatio: 0, endRatio: 1, isThai }]);
  }

  const wantThreeLines = totalWidth > maxUnitsPerLine * 1.95 && tokens.length >= 4;
  let slices: Array<[number, number]> = [[0, tokens.length]];

  if (!wantThreeLines) {
    let bestSplit = 1;
    let bestScore = Number.POSITIVE_INFINITY;

    for (let i = 1; i < tokens.length; i++) {
      const leftText = joinAtomicRange(tokens, 0, i);
      const rightText = joinAtomicRange(tokens, i, tokens.length);
      const leftW = measureVisualWidth(leftText);
      const rightW = measureVisualWidth(rightText);
      const bonus = tokens[i - 1].naturalBreakAfter ? 3.5 : 0;
      const score = scoreSplitWidths(
        [leftW, rightW],
        [i, tokens.length - i],
        maxUnitsPerLine,
        bonus
      );
      if (score < bestScore) {
        bestScore = score;
        bestSplit = i;
      }
    }

    slices = [
      [0, bestSplit],
      [bestSplit, tokens.length],
    ];
  } else {
    let bestPair: [number, number] = [
      Math.max(1, Math.floor(tokens.length / 3)),
      Math.max(2, Math.floor((tokens.length * 2) / 3)),
    ];
    let bestScore = Number.POSITIVE_INFINITY;

    for (let i = 1; i < tokens.length - 1; i++) {
      const w1 = measureVisualWidth(joinAtomicRange(tokens, 0, i));
      if (w1 > maxUnitsPerLine * 1.35) break;
      for (let j = i + 1; j < tokens.length; j++) {
        const w2 = measureVisualWidth(joinAtomicRange(tokens, i, j));
        if (w2 > maxUnitsPerLine * 1.35) break;
        const w3 = measureVisualWidth(joinAtomicRange(tokens, j, tokens.length));
        const bonus =
          (tokens[i - 1].naturalBreakAfter ? 3.0 : 0) +
          (tokens[j - 1].naturalBreakAfter ? 3.0 : 0);
        const score = scoreSplitWidths(
          [w1, w2, w3],
          [i, j - i, tokens.length - j],
          maxUnitsPerLine,
          bonus
        );
        if (score < bestScore) {
          bestScore = score;
          bestPair = [i, j];
        }
      }
    }

    slices = [
      [0, bestPair[0]],
      [bestPair[0], bestPair[1]],
      [bestPair[1], tokens.length],
    ];
  }

  const rawLines = slices
    .map(([s, e]) => joinAtomicRange(tokens, s, e).trim())
    .filter((t) => t.length > 0);
  const lineWidths = rawLines.map((t) => Math.max(1, measureVisualWidth(t)));
  const sumW = lineWidths.reduce((a, b) => a + b, 0);

  let cursor = 0;
  return storeResult(
    rawLines.map((lineText, idx) => {
      const startRatio = cursor;
      const endRatio = idx === rawLines.length - 1 ? 1 : Math.min(1, cursor + lineWidths[idx] / sumW);
      cursor = endRatio;
      return {
        text: lineText,
        startRatio,
        endRatio,
        isThai: hasThaiScript(lineText) || isThai,
      };
    })
  );
}

export interface BalancedWordEntry {
  word: SyncedWord;
  originalIndex: number;
}

export interface BalancedWordRow {
  words: BalancedWordEntry[];
  isThai: boolean;
}

function measureWordSliceWidth(words: SyncedWord[], start: number, end: number): number {
  let w = 0;
  for (let i = start; i < end; i++) {
    if (i > start && shouldInsertSpaceBetween(words[i - 1].text, words[i].text)) {
      w += 0.55;
    }
    w += measureVisualWidth(words[i].text);
  }
  return w;
}

/**
 * Splits word-level SyncedWord[] arrays into visually balanced rows so
 * word-by-word karaoke never leaves an orphan word hanging on line 2.
 */
export function splitBalancedWordRows(
  words: SyncedWord[],
  maxUnitsPerLine = 30
): BalancedWordRow[] {
  if (words.length === 0) return [];
  const fullText = words.map((w) => w.text).join('');
  const isThai = hasThaiScript(fullText);
  const totalWidth = measureWordSliceWidth(words, 0, words.length);

  const makeRow = (start: number, end: number): BalancedWordRow => ({
    words: words.slice(start, end).map((word, offset) => ({
      word,
      originalIndex: start + offset,
    })),
    isThai,
  });

  if (totalWidth <= maxUnitsPerLine || words.length <= 1) {
    return [makeRow(0, words.length)];
  }

  const wantThree = totalWidth > maxUnitsPerLine * 1.95 && words.length >= 4;
  if (!wantThree) {
    let bestSplit = 1;
    let bestScore = Number.POSITIVE_INFINITY;
    for (let i = 1; i < words.length; i++) {
      const w1 = measureWordSliceWidth(words, 0, i);
      const w2 = measureWordSliceWidth(words, i, words.length);
      const bonus = PHRASE_BREAK_END_RE.test(words[i - 1].text) ? 3.5 : 0;
      const score = scoreSplitWidths([w1, w2], [i, words.length - i], maxUnitsPerLine, bonus);
      if (score < bestScore) {
        bestScore = score;
        bestSplit = i;
      }
    }
    return [makeRow(0, bestSplit), makeRow(bestSplit, words.length)];
  }

  let bestPair: [number, number] = [
    Math.max(1, Math.floor(words.length / 3)),
    Math.max(2, Math.floor((words.length * 2) / 3)),
  ];
  let bestScore = Number.POSITIVE_INFINITY;
  for (let i = 1; i < words.length - 1; i++) {
    const w1 = measureWordSliceWidth(words, 0, i);
    if (w1 > maxUnitsPerLine * 1.35) break;
    for (let j = i + 1; j < words.length; j++) {
      const w2 = measureWordSliceWidth(words, i, j);
      if (w2 > maxUnitsPerLine * 1.35) break;
      const w3 = measureWordSliceWidth(words, j, words.length);
      const bonus =
        (PHRASE_BREAK_END_RE.test(words[i - 1].text) ? 3.0 : 0) +
        (PHRASE_BREAK_END_RE.test(words[j - 1].text) ? 3.0 : 0);
      const score = scoreSplitWidths(
        [w1, w2, w3],
        [i, j - i, words.length - j],
        maxUnitsPerLine,
        bonus
      );
      if (score < bestScore) {
        bestScore = score;
        bestPair = [i, j];
      }
    }
  }
  return [
    makeRow(0, bestPair[0]),
    makeRow(bestPair[0], bestPair[1]),
    makeRow(bestPair[1], words.length),
  ];
}
