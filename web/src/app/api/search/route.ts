import { NextRequest, NextResponse } from 'next/server';
import {
  canonicalizeSource,
  detectKaraokeDirect,
  parseArtistTitle,
  parseYouTubeId,
} from '@/lib/karaoke-detect';
import {
  findCachedSongsByCanonicalKeys,
  searchCachedSongs,
} from '@/lib/data/room-store';
import { searchYouTubeVideos, type YouTubeSearchItem } from '@/lib/youtube-search';

export async function GET(req: NextRequest) {
  const q = (req.nextUrl.searchParams.get('q') || '').trim();
  const requestedLimit = Number(req.nextUrl.searchParams.get('limit') || '8');
  const limit = Math.max(1, Math.min(24, Number.isFinite(requestedLimit) ? requestedLimit : 8));
  const cached = await searchCachedSongs(q);

  const ytId = parseYouTubeId(q);
  let youtubeProbe: YouTubeSearchItem | null = null;
  let youtubeResults: YouTubeSearchItem[] = [];

  if (ytId) {
    const canonical = canonicalizeSource(q);
    let rawTitle = `YouTube Video (${ytId})`;
    let authorName = '';
    try {
      const oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(canonical.sourceUrl)}&format=json`;
      const res = await fetch(oembedUrl, { signal: AbortSignal.timeout(4000) });
      if (res.ok) {
        const meta = (await res.json()) as { title?: string; author_name?: string };
        if (meta.title) rawTitle = meta.title;
        if (meta.author_name) authorName = meta.author_name;
      }
    } catch {
      // Offline or rate-limited; fall back gracefully
    }

    const parsed = parseArtistTitle(rawTitle, authorName);
    const matched = await findCachedSongsByCanonicalKeys([canonical.canonicalKey]);
    youtubeProbe = {
      youtubeId: ytId,
      canonicalKey: canonical.canonicalKey,
      sourceUrl: canonical.sourceUrl,
      rawTitle,
      title: parsed.title,
      artist: parsed.artist || authorName,
      channel: authorName,
      durationText: '',
      durationSec: 0,
      viewsText: '',
      thumbnailUrl: canonical.thumbnailUrl!,
      isKaraokeDirect: detectKaraokeDirect(rawTitle),
      cachedSong: matched[canonical.canonicalKey] || null,
    };
  } else if (q.length >= 2) {
    const rawResults = await searchYouTubeVideos(q, limit);
    const matchedByKey = await findCachedSongsByCanonicalKeys(
      rawResults.map((r) => r.canonicalKey)
    );
    youtubeResults = rawResults.map((item) => ({
      ...item,
      cachedSong: matchedByKey[item.canonicalKey] || null,
    }));
  }

  return NextResponse.json(
    {
      query: q,
      limit,
      hasMore: youtubeResults.length >= limit && limit < 24,
      youtubeProbe,
      cached,
      youtubeResults,
    },
    {
      headers: {
        'Cache-Control':
          q.length >= 2 && !ytId
            ? 'public, s-maxage=30, stale-while-revalidate=60'
            : 'no-store',
      },
    }
  );
}
