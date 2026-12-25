import { NextRequest, NextResponse } from 'next/server';

export async function GET(req: NextRequest) {
  const q = (req.nextUrl.searchParams.get('q') || '').trim();
  if (!q || /^https?:\/\//i.test(q) || q.length > 120) {
    return NextResponse.json(
      { query: q, suggestions: [] },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  }

  try {
    const url =
      `https://suggestqueries.google.com/complete/search?client=firefox&ds=yt&hl=th&gl=TH` +
      `&q=${encodeURIComponent(q)}`;
    const res = await fetch(url, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Accept-Language': 'th-TH,th;q=0.9,en;q=0.8',
      },
      signal: AbortSignal.timeout(2500),
    });

    if (!res.ok) {
      return NextResponse.json({ query: q, suggestions: [] });
    }

    const payload = (await res.json()) as unknown;
    const rawList = Array.isArray(payload) && Array.isArray(payload[1]) ? payload[1] : [];

    const seen = new Set<string>();
    const lowerQ = q.toLowerCase();
    const suggestions: string[] = [];

    for (const item of rawList) {
      if (typeof item !== 'string') continue;
      const text = item.trim();
      if (!text) continue;
      const key = text.toLowerCase();
      if (seen.has(key)) continue;
      if (key === lowerQ && rawList.length > 1) continue;
      seen.add(key);
      suggestions.push(text);
      if (suggestions.length >= 6) break;
    }

    return NextResponse.json(
      { query: q, suggestions },
      {
        headers: {
          'Cache-Control': 'public, s-maxage=120, stale-while-revalidate=300',
        },
      }
    );
  } catch {
    return NextResponse.json({ query: q, suggestions: [] });
  }
}
