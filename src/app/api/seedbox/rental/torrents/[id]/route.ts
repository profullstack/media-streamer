/**
 * DELETE /api/seedbox/rental/torrents/[id]: remove one of the member's torrents.
 * Files are deleted from the host only when no other renter holds the same infohash.
 */

import { NextRequest, NextResponse } from 'next/server';
import { getCurrentUser } from '@/lib/auth';
import { getRentalService, rentalErrorResponse } from '@/lib/seedbox/rental/service';

export const dynamic = 'force-dynamic';

type Ctx = { params: Promise<{ id: string }> };

export async function DELETE(_request: NextRequest, { params }: Ctx): Promise<Response> {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
  const { id } = await params;
  try {
    await getRentalService().removeTorrent(user.id, id);
    return NextResponse.json({ ok: true });
  } catch (error) {
    return rentalErrorResponse(error);
  }
}
