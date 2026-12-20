const KARAOKE_KEYWORDS = [
  'คาราโอเกะ',
  'karaoke',
  'instrumental',
  'off vocal',
  'no vocal',
  'backing track',
  'minus one',
  'ดนตรีอย่างเดียว',
  'ไม่มีเสียงร้อง',
];

const YT_PATTERNS = [
  /(?:youtube\.com\/watch\?.*v=)([a-zA-Z0-9_-]{11})/,
  /(?:youtu\.be\/)([a-zA-Z0-9_-]{11})/,
  /(?:youtube\.com\/embed\/)([a-zA-Z0-9_-]{11})/,
  /(?:youtube\.com\/shorts\/)([a-zA-Z0-9_-]{11})/,
  /(?:music\.youtube\.com\/watch\?.*v=)([a-zA-Z0-9_-]{11})/,
];

const THAI_CHAR_RE = /[\u0E00-\u0E7F]/;

export function parseYouTubeId(input: string): string | null {
  const trimmed = input.trim();
  if (/^[a-zA-Z0-9_-]{11}$/.test(trimmed)) {
    return trimmed;
  }
  for (const pattern of YT_PATTERNS) {
    const match = trimmed.match(pattern);
    if (match?.[1]) return match[1];
  }
  return null;
}

export function canonicalizeSource(input: string): {
  canonicalKey: string;
  youtubeId: string | null;
  sourceUrl: string;
  thumbnailUrl: string | null;
} {
  const ytId = parseYouTubeId(input);
  if (ytId) {
    return {
      canonicalKey: `yt_${ytId}`,
      youtubeId: ytId,
      sourceUrl: `https://www.youtube.com/watch?v=${ytId}`,
      thumbnailUrl: `https://i.ytimg.com/vi/${ytId}/hqdefault.jpg`,
    };
  }

  const normalized = input
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '_')
    .replace(/[^a-z0-9\u0E00-\u0E7F_-]/g, '')
    .slice(0, 64);

  return {
    canonicalKey: `q_${normalized || 'untitled'}`,
    youtubeId: null,
    sourceUrl: input.trim(),
    thumbnailUrl: null,
  };
}

export function detectKaraokeDirect(title: string): boolean {
  const lower = title.toLowerCase();
  return KARAOKE_KEYWORDS.some((kw) => lower.includes(kw));
}

export function parseDurationTextToSec(text?: string | null): number {
  if (!text) return 0;
  const parts = text
    .trim()
    .split(':')
    .map((p) => Number(p));
  if (parts.some((n) => !Number.isFinite(n) || n < 0)) return 0;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return 0;
}

export function parseArtistTitle(
  rawTitle: string,
  channelName?: string
): { artist: string; title: string } {
  let cleaned = rawTitle
    // Strip |Official MV|, [Official Video], (เนื้อเพลง), 【...】, etc.
    .replace(
      /\s*\|[^|]*(official|mv|m\/v|audio|video|lyrics?|เนื้อเพลง|คาราโอเกะ|karaoke|hd|4k)[^|]*\|/gi,
      ''
    )
    .replace(
      /\s*[\[(【](official\s*m\/?v|official\s*audio|official\s*video|lyric\s*video|lyrics?|เนื้อเพลง|mv|hd|4k|คาราโอเกะ|karaoke)[\])】]/gi,
      ''
    )
    .replace(/\s+live\s+at\s+.+$/i, '')
    .trim();

  // Strip trailing lyric quotes after [เนื้อเพลง] if any remained
  cleaned = cleaned.replace(/\s*\[เนื้อเพลง\].*$/i, '').trim();

  // Strip event/concert prefix before `:` when followed by `A - B`
  // e.g. "ROCK MOUNTAIN 2024 : ถ้าเธอรักฉันจริง - Three Man Down"
  const colonIdx = cleaned.indexOf(':');
  if (colonIdx > 0 && colonIdx < 45) {
    const afterColon = cleaned.slice(colonIdx + 1).trim();
    if (/\s[-—–]\s/.test(afterColon)) {
      cleaned = afterColon;
    }
  }

  // Strip trailing `| Show Name` when `A - B` already exists before `|`
  const pipeIdx = cleaned.indexOf(' | ');
  if (pipeIdx > 0 && /\s[-—–]\s/.test(cleaned.slice(0, pipeIdx))) {
    cleaned = cleaned.slice(0, pipeIdx).trim();
  }

  for (const sep of [' - ', ' — ', ' – ']) {
    const idx = cleaned.indexOf(sep);
    if (idx > 0) {
      const left = cleaned.slice(0, idx).trim();
      const right = cleaned.slice(idx + sep.length).trim();
      if (!left || !right) continue;

      const ch = (channelName || '').trim().toLowerCase();
      const leftLower = left.toLowerCase();
      const rightLower = right.toLowerCase();

      // 1. Channel name hint
      if (ch && ch.length >= 3) {
        if (ch.includes(leftLower) || leftLower.includes(ch)) {
          return { artist: left, title: right };
        }
        if (ch.includes(rightLower) || rightLower.includes(ch)) {
          return { artist: right, title: left };
        }
      }

      // 2. Thai YouTube MV convention: "ชื่อเพลง - ศิลปิน" (e.g. "ถ้าเธอรักฉันจริง - Three Man Down")
      if (THAI_CHAR_RE.test(left)) {
        return { artist: right, title: left };
      }

      // 3. International / English-left convention: "Artist - Title" (e.g. "Paper Planes - ทรงอย่างแบด")
      return { artist: left, title: right };
    }
  }

  // Fallback for `A | B` if no dash separator existed
  if (pipeIdx > 0) {
    const left = cleaned.slice(0, pipeIdx).trim();
    const right = cleaned.slice(pipeIdx + 3).trim();
    if (THAI_CHAR_RE.test(left)) {
      return { artist: right, title: left };
    }
    return { artist: left, title: right };
  }

  return {
    artist: (channelName || '').trim(),
    title: cleaned || rawTitle.trim(),
  };
}
