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

export function parseArtistTitle(rawTitle: string): { artist: string; title: string } {
  const cleaned = rawTitle
    .replace(
      /\s*[\[(](official\s*m\/?v|official\s*audio|official\s*video|lyrics?|mv|hd|4k|คาราโอเกะ|karaoke)[\])]/gi,
      ''
    )
    .trim();

  for (const sep of [' - ', ' — ', ' – ', ' | ']) {
    const idx = cleaned.indexOf(sep);
    if (idx > 0) {
      return {
        artist: cleaned.slice(0, idx).trim(),
        title: cleaned.slice(idx + sep.length).trim(),
      };
    }
  }

  return {
    artist: '',
    title: cleaned || rawTitle.trim(),
  };
}
