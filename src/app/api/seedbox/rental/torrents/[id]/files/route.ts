/**
 * Finished files of one of the member's torrents, through our proxy only.
 *
 * @route GET  /api/seedbox/rental/torrents/[id]/files            list { files: [{ path, size }] }
 * @route GET  /api/seedbox/rental/torrents/[id]/files?path=a/b   download one file (Range supported)
 * @route HEAD /api/seedbox/rental/torrents/[id]/files?path=a/b
 *
 * The host's file server is never exposed: the path is resolved under the name torlink
 * reported for an infohash this member owns, and anything else reads as not found.
 */

import { NextRequest, NextResponse } from 'next/server';
import { getCurrentUser } from '@/lib/auth';
import { getRentalService, rentalErrorResponse } from '@/lib/seedbox/rental/service';

export const dynamic = 'force-dynamic';

type Ctx = { params: Promise<{ id: string }> };

async function handle(request: NextRequest, { params }: Ctx, method: 'GET' | 'HEAD'): Promise<Response> {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
  const { id } = await params;
  const path = request.nextUrl.searchParams.get('path');
  const service = getRentalService();
  try {
    if (path === null && method === 'GET') {
      return NextResponse.json({ files: await service.listFiles(user.id, id) }, { headers: { 'cache-control': 'no-store' } });
    }
    return await service.downloadFile(user.id, id, path, {
      method,
      range: request.headers.get('range'),
      signal: request.signal,
    });
  } catch (error) {
    return rentalErrorResponse(error);
  }
}

export async function GET(request: NextRequest, ctx: Ctx): Promise<Response> {
  return handle(request, ctx, 'GET');
}

export async function HEAD(request: NextRequest, ctx: Ctx): Promise<Response> {
  return handle(request, ctx, 'HEAD');
}
