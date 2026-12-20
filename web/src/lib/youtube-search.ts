import {
  detectKaraokeDirect,
  parseArtistTitle,
  parseDurationTextToSec,
} from './karaoke-detect';
import type { SlimQueueSong } from './types';

export interface YouTubeSearchItem {
  youtubeId: string;
  canonicalKey: string;
  sourceUrl: string;
  rawTitle: string;
  title: string;
  artist: string;
  channel: string;
  durationText: string;
  durationSec: number;
  viewsText: string;
  thumbnailUrl: string;
  isKaraokeDirect: boolean;
  cachedSong?: SlimQueueSong | null;
}

interface CacheEntry {
  expiresAt: number;
  items: YouTubeSearchItem[];
}

const SEARCH_TTL_MS = 3 * 60 * 1000;
const MAX_CACHE_ENTRIES = 200;
const searchCache = new Map<string, CacheEntry>();

function getCached(key: string): YouTubeSearchItem[] | null {
  const entry = searchCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    searchCache.delete(key);
    return null;
  }
  return entry.items;
}

function setCached(key: string, items: YouTubeSearchItem[]): void {
  if (searchCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = searchCache.keys().next().value;
    if (oldest) searchCache.delete(oldest);
  }
  searchCache.set(key, { expiresAt: Date.now() + SEARCH_TTL_MS, items });
}

function buildItem(raw: {
  videoId: string;
  rawTitle: string;
  channel: string;
  durationText?: string;
  durationSec?: number;
  viewsText?: string;
  thumbnailUrl?: string;
}): YouTubeSearchItem {
  const parsed = parseArtistTitle(raw.rawTitle, raw.channel);
  const durText = raw.durationText || '';
  const durSec =
    typeof raw.durationSec === 'number' && raw.durationSec > 0
      ? raw.durationSec
      : parseDurationTextToSec(durText);

  return {
    youtubeId: raw.videoId,
    canonicalKey: `yt_${raw.videoId}`,
    sourceUrl: `https://www.youtube.com/watch?v=${raw.videoId}`,
    rawTitle: raw.rawTitle,
    title: parsed.title,
    artist: parsed.artist,
    channel: raw.channel,
    durationText: durText,
    durationSec: durSec,
    viewsText: raw.viewsText || '',
    thumbnailUrl: raw.thumbnailUrl || `https://i.ytimg.com/vi/${raw.videoId}/hqdefault.jpg`,
    isKaraokeDirect: detectKaraokeDirect(raw.rawTitle),
  };
}

async function searchViaOfficialApi(
  query: string,
  limit: number,
  apiKey: string
): Promise<YouTubeSearchItem[]> {
  const url =
    `https://www.googleapis.com/youtube/v3/search?part=snippet&type=video` +
    `&maxResults=${limit}&regionCode=TH&relevanceLanguage=th` +
    `&q=${encodeURIComponent(query)}&key=${encodeURIComponent(apiKey)}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(6000) });
  if (!res.ok) return [];
  const data = (await res.json()) as {
    items?: Array<{
      id?: { videoId?: string };
      snippet?: {
        title?: string;
        channelTitle?: string;
        thumbnails?: { high?: { url?: string }; medium?: { url?: string } };
      };
    }>;
  };
  return (data.items || [])
    .filter((i) => Boolean(i.id?.videoId))
    .map((i) =>
      buildItem({
        videoId: i.id!.videoId!,
        rawTitle: i.snippet?.title || 'Untitled',
        channel: i.snippet?.channelTitle || '',
        thumbnailUrl: i.snippet?.thumbnails?.high?.url || i.snippet?.thumbnails?.medium?.url,
      })
    );
}

async function searchViaYouTubeHtml(query: string, limit: number): Promise<YouTubeSearchItem[]> {
  const url = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}&hl=th&gl=TH`;
  const res = await fetch(url, {
    headers: {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'Accept-Language': 'th-TH,th;q=0.9,en;q=0.8',
    },
    signal: AbortSignal.timeout(7000),
  });
  if (!res.ok) return [];
  const html = await res.text();

  const match =
    html.match(/var ytInitialData = (\{[\s\S]*?\});<\/script>/) ||
    html.match(/window\["ytInitialData"\] = (\{[\s\S]*?\});/);
  if (!match?.[1]) return [];

  const data = JSON.parse(match[1]) as {
    contents?: {
      twoColumnSearchResultsRenderer?: {
        primaryContents?: {
          sectionListRenderer?: {
            contents?: Array<{
              itemSectionRenderer?: {
                contents?: Array<{
                  videoRenderer?: {
                    videoId?: string;
                    title?: { runs?: Array<{ text?: string }> };
                    ownerText?: { runs?: Array<{ text?: string }> };
                    lengthText?: { simpleText?: string };
                    shortViewCountText?: { simpleText?: string; runs?: Array<{ text?: string }> };
                    thumbnail?: { thumbnails?: Array<{ url?: string }> };
                  };
                }>;
              };
            }>;
          };
        };
      };
    };
  };

  const sections =
    data.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer?.contents ||
    [];
  const results: YouTubeSearchItem[] = [];
  const seen = new Set<string>();

  for (const section of sections) {
    const entries = section.itemSectionRenderer?.contents || [];
    for (const entry of entries) {
      const v = entry.videoRenderer;
      if (!v?.videoId || seen.has(v.videoId)) continue;
      seen.add(v.videoId);

      const rawTitle = (v.title?.runs || []).map((r) => r.text || '').join('').trim();
      if (!rawTitle) continue;
      const channel = v.ownerText?.runs?.[0]?.text || '';
      const durationText = v.lengthText?.simpleText || '';
      const viewsText =
        v.shortViewCountText?.simpleText ||
        (v.shortViewCountText?.runs || []).map((r) => r.text || '').join('');
      const thumbs = v.thumbnail?.thumbnails || [];
      const bestThumb = thumbs[thumbs.length - 1]?.url;

      results.push(
        buildItem({
          videoId: v.videoId,
          rawTitle,
          channel,
          durationText,
          viewsText,
          thumbnailUrl: bestThumb,
        })
      );
      if (results.length >= limit) return results;
    }
  }

  return results;
}

async function searchViaHomePcFallback(query: string, limit: number): Promise<YouTubeSearchItem[]> {
  const baseUrl = process.env.HOME_PC_WORKER_URL;
  if (!baseUrl) return [];
  try {
    const res = await fetch(
      `${baseUrl.replace(/\/$/, '')}/search?q=${encodeURIComponent(query)}&limit=${limit}`,
      { signal: AbortSignal.timeout(7000) }
    );
    if (!res.ok) return [];
    const data = (await res.json()) as {
      items?: Array<{
        videoId: string;
        rawTitle: string;
        channel?: string;
        durationText?: string;
        durationSec?: number;
        viewsText?: string;
        thumbnailUrl?: string;
      }>;
    };
    return (data.items || []).map((i) =>
      buildItem({
        videoId: i.videoId,
        rawTitle: i.rawTitle,
        channel: i.channel || '',
        durationText: i.durationText,
        durationSec: i.durationSec,
        viewsText: i.viewsText,
        thumbnailUrl: i.thumbnailUrl,
      })
    );
  } catch {
    return [];
  }
}

export async function searchYouTubeVideos(
  query: string,
  limit = 8
): Promise<YouTubeSearchItem[]> {
  const normalized = query.trim();
  if (normalized.length < 2) return [];

  const cacheKey = `${normalized.toLowerCase()}::${limit}`;
  const hit = getCached(cacheKey);
  if (hit) return hit;

  let items: YouTubeSearchItem[] = [];

  if (process.env.YOUTUBE_API_KEY) {
    try {
      items = await searchViaOfficialApi(normalized, limit, process.env.YOUTUBE_API_KEY);
    } catch {
      items = [];
    }
  }

  if (items.length === 0) {
    try {
      items = await searchViaYouTubeHtml(normalized, limit);
    } catch {
      items = [];
    }
  }

  if (items.length === 0) {
    items = await searchViaHomePcFallback(normalized, limit);
  }

  if (items.length > 0) {
    setCached(cacheKey, items);
  }
  return items;
}
