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

interface SponsorSegment {
  category?: string;
  segment?: [number, number];
}

async function fetchSponsorBlockMvTiming(youtubeId: string): Promise<{
  mvIntroEndSec: number;
  mvOutroStartSec: number | null;
}> {
  if (!youtubeId || !/^[a-zA-Z0-9_-]{11}$/.test(youtubeId)) {
    return { mvIntroEndSec: 0, mvOutroStartSec: null };
  }

  try {
    const url = `https://sponsor.ajay.app/api/skipSegments?videoID=${encodeURIComponent(
      youtubeId
    )}&categories=${encodeURIComponent('["music_offtopic","intro"]')}`;
    const res = await fetch(url, {
      headers: { 'User-Agent': 'BandBoxKaraoke/1.0' },
      signal: AbortSignal.timeout(3500),
    });
    if (!res.ok) return { mvIntroEndSec: 0, mvOutroStartSec: null };

    const segments = (await res.json()) as SponsorSegment[];
    if (!Array.isArray(segments) || segments.length === 0) {
      return { mvIntroEndSec: 0, mvOutroStartSec: null };
    }

    // Prefer `music_offtopic` starting near 0s, fall back to `intro`
    const leadingOfftopic = segments.find(
      (s) =>
        s.category === 'music_offtopic' &&
        Array.isArray(s.segment) &&
        s.segment[0] <= 3 &&
        s.segment[1] > 3
    );
    const leadingIntro = segments.find(
      (s) =>
        s.category === 'intro' &&
        Array.isArray(s.segment) &&
        s.segment[0] <= 3 &&
        s.segment[1] > 3
    );
    const trailingOfftopic = segments.find(
      (s) =>
        s.category === 'music_offtopic' &&
        Array.isArray(s.segment) &&
        s.segment[0] > 60
    );

    const mvIntroEndSec = leadingOfftopic?.segment?.[1] ?? leadingIntro?.segment?.[1] ?? 0;
    const mvOutroStartSec = trailingOfftopic?.segment?.[0] ?? null;

    return { mvIntroEndSec, mvOutroStartSec };
  } catch {
    return { mvIntroEndSec: 0, mvOutroStartSec: null };
  }
}

export async function GET(req: NextRequest) {
  const title = (req.nextUrl.searchParams.get('title') || '').trim();
  const artist = (req.nextUrl.searchParams.get('artist') || '').trim();
  const youtubeId = (req.nextUrl.searchParams.get('youtubeId') || '').trim();
  const q = [artist, title].filter(Boolean).join(' ').trim();

  if (!q) {
    return NextResponse.json({ error: 'Missing title or artist' }, { status: 400 });
  }

  const [mvTiming, lrcRes] = await Promise.all([
    fetchSponsorBlockMvTiming(youtubeId),
    fetch(`https://lrclib.net/api/search?q=${encodeURIComponent(q)}`, {
      headers: { 'User-Agent': 'BandBoxKaraoke/1.0' },
      signal: AbortSignal.timeout(6000),
    }).catch(() => null),
  ]);

  const suggestedOffsetMs =
    mvTiming.mvIntroEndSec > 3 ? -Math.round(mvTiming.mvIntroEndSec * 1000) : 0;

  if (!lrcRes || !lrcRes.ok) {
    return NextResponse.json({
      source: 'none',
      lines: [],
      plainLyrics: null,
      trackDurationSec: 0,
      ...mvTiming,
      suggestedOffsetMs,
    });
  }

  try {
    const items = (await lrcRes.json()) as LrclibItem[];
    if (!Array.isArray(items) || items.length === 0) {
      return NextResponse.json({
        source: 'none',
        lines: [],
        plainLyrics: null,
        trackDurationSec: 0,
        ...mvTiming,
        suggestedOffsetMs,
      });
    }

    const syncedMatch = items.find((i) => Boolean(i.syncedLyrics));
    if (syncedMatch?.syncedLyrics) {
      const lines = parseLrc(syncedMatch.syncedLyrics);
      return NextResponse.json({
        source: 'lrclib',
        matchedTitle: syncedMatch.trackName || title,
        matchedArtist: syncedMatch.artistName || artist,
        trackDurationSec: Number(syncedMatch.duration || 0),
        lines,
        plainLyrics: syncedMatch.plainLyrics || null,
        ...mvTiming,
        suggestedOffsetMs,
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
      trackDurationSec: Number(items[0].duration || 0),
      lines: fallbackLines,
      plainLyrics: plain,
      ...mvTiming,
      suggestedOffsetMs,
    });
  } catch {
    return NextResponse.json({
      source: 'none',
      lines: [],
      plainLyrics: null,
      trackDurationSec: 0,
      ...mvTiming,
      suggestedOffsetMs,
    });
  }
}
