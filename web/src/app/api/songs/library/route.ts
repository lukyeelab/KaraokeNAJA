import { NextRequest, NextResponse } from 'next/server';
import { listReadySongsLibrary } from '@/lib/data/room-store';

export async function GET(req: NextRequest) {
  const sp = req.nextUrl.searchParams;
  const query = (sp.get('q') || '').trim();
  const rawLimit = Number(sp.get('limit') || '12');
  const rawOffset = Number(sp.get('offset') || '0');
  const limit = Math.max(1, Math.min(40, Number.isFinite(rawLimit) ? Math.floor(rawLimit) : 12));
  const offset = Math.max(0, Number.isFinite(rawOffset) ? Math.floor(rawOffset) : 0);

  const result = await listReadySongsLibrary({ query, limit, offset });
  return NextResponse.json(
    {
      query,
      limit,
      offset,
      ...result,
    },
    {
      headers: {
        'Cache-Control': 'public, s-maxage=10, stale-while-revalidate=30',
      },
    }
  );
}
