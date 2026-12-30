/**
 * @route GET /api/seeded: torrents our own seedboxes hold because the files were uploaded here.
 *
 * For every signed-in member, and only this list: the index itself stays off in
 * legal mode. What can be on it is decided where it is written
 * (src/lib/torrent-index/seeded-here.ts): an admin's own files on the pool, or a
 * paid /swarm request under an open licence or in the public domain.
 */
import { NextRequest, NextResponse } from 'next/server';
import { getCurrentUser } from '@/lib/auth';
import { listSeededHere } from '@/lib/torrent-index/seeded-here';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest): Promise<NextResponse> {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
  try {
    const limit = Number(request.nextUrl.searchParams.get('limit') ?? 100);
    const torrents = await listSeededHere(Number.isFinite(limit) ? limit : 100, Number(request.nextUrl.searchParams.get('offset') ?? 0));
    return NextResponse.json({ torrents }, { headers: { 'cache-control': 'no-store' } });
  } catch (error) {
    console.error('[seeded]', error instanceof Error ? error.message : error);
    return NextResponse.json({ error: 'The list could not be read just now' }, { status: 500 });
  }
}
