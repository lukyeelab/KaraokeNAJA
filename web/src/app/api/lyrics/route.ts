import { NextRequest, NextResponse } from 'next/server';
import { parseLrc } from '@/lib/lrc-parser';

interface LrclibItem {
  id: number;
  trackName?: string;
  artistName?: string;
  duration?: number;
  syncedLyrics?: string | null;
  plainLyrics?: string | null;
}

export async function GET(req: NextRequest) {
  const title = (req.nextUrl.searchParams.get('title') || '').trim();
  const artist = (req.nextUrl.searchParams.get('artist') || '').trim();
  const q = [artist, title].filter(Boolean).join(' ').trim();

  if (!q) {
    return NextResponse.json({ error: 'Missing title or artist' }, { status: 400 });
  }

  try {
    const res = await fetch(
      `https://lrclib.net/api/search?q=${encodeURIComponent(q)}`,
      {
        headers: { 'User-Agent': 'BandBoxKaraoke/1.0' },
        signal: AbortSignal.timeout(6000),
      }
    );

    if (!res.ok) {
      return NextResponse.json({ source: 'none', lines: [], plainLyrics: null });
    }

    const items = (await res.json()) as LrclibItem[];
    if (!Array.isArray(items) || items.length === 0) {
      return NextResponse.json({ source: 'none', lines: [], plainLyrics: null });
    }

    const syncedMatch = items.find((i) => Boolean(i.syncedLyrics));
    if (syncedMatch?.syncedLyrics) {
      const lines = parseLrc(syncedMatch.syncedLyrics);
      return NextResponse.json({
        source: 'lrclib',
        matchedTitle: syncedMatch.trackName || title,
        matchedArtist: syncedMatch.artistName || artist,
        lines,
        plainLyrics: syncedMatch.plainLyrics || null,
      });
    }

    const plain = items[0].plainLyrics || null;
    const fallbackLines = plain
      ? plain
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean)
          .map((text, idx) => ({
            start: idx * 4,
            end: (idx + 1) * 4,
            text,
            words: [],
          }))
      : [];

    return NextResponse.json({
      source: plain ? 'lrclib_plain' : 'none',
      matchedTitle: items[0].trackName || title,
      matchedArtist: items[0].artistName || artist,
      lines: fallbackLines,
      plainLyrics: plain,
    });
  } catch {
    return NextResponse.json({ source: 'none', lines: [], plainLyrics: null });
  }
}
