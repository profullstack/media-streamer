/**
 * The member's torrents on the BitTorrented seedbox.
 *
 * @route GET  /api/seedbox/rental/torrents            only this member's torrents, with live progress
 * @route POST /api/seedbox/rental/torrents { magnet } add one (refused at a zero GB balance)
 */

import { NextRequest, NextResponse } from 'next/server';
import { getCurrentUser } from '@/lib/auth';
import { getRentalService, rentalErrorResponse } from '@/lib/seedbox/rental/service';

export const dynamic = 'force-dynamic';

export async function GET(): Promise<Response> {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
  try {
    const torrents = await getRentalService().listTorrents(user.id);
    return NextResponse.json({ torrents }, { headers: { 'cache-control': 'no-store' } });
  } catch (error) {
    return rentalErrorResponse(error);
  }
}

export async function POST(request: NextRequest): Promise<Response> {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
  const body = (await request.json().catch(() => ({}))) as { magnet?: unknown };
  try {
    const torrent = await getRentalService().addTorrent(user.id, body.magnet);
    return NextResponse.json({ ok: true, id: torrent.id });
  } catch (error) {
    return rentalErrorResponse(error);
  }
}
