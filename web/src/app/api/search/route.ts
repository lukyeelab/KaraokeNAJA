import { NextRequest, NextResponse } from 'next/server';
import {
  canonicalizeSource,
  detectKaraokeDirect,
  parseArtistTitle,
  parseYouTubeId,
} from '@/lib/karaoke-detect';
import { searchCachedSongs } from '@/lib/data/room-store';

export async function GET(req: NextRequest) {
  const q = (req.nextUrl.searchParams.get('q') || '').trim();
  const cached = await searchCachedSongs(q);

  const ytId = parseYouTubeId(q);
  let youtubeProbe: {
    youtubeId: string;
    canonicalKey: string;
    sourceUrl: string;
    title: string;
    artist: string;
    rawTitle: string;
    thumbnailUrl: string;
    isKaraokeDirect: boolean;
  } | null = null;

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

    const parsed = parseArtistTitle(rawTitle);
    youtubeProbe = {
      youtubeId: ytId,
      canonicalKey: canonical.canonicalKey,
      sourceUrl: canonical.sourceUrl,
      title: parsed.title,
      artist: parsed.artist || authorName,
      rawTitle,
      thumbnailUrl: canonical.thumbnailUrl!,
      isKaraokeDirect: detectKaraokeDirect(rawTitle),
    };
  }

  return NextResponse.json({
    query: q,
    youtubeProbe,
    cached,
  });
}
