/**
 * GET /api/seedbox/rental: the signed-in member's BitTorrented seedbox overview
 * (hosts, GB balance, packs at the host's per-GB rate, whether the current rental
 * terms are accepted). See src/lib/seedbox/rental/service.ts.
 */

import { NextResponse } from 'next/server';
import { getCurrentUser } from '@/lib/auth';
import { getRentalService, rentalErrorResponse } from '@/lib/seedbox/rental/service';

export const dynamic = 'force-dynamic';

export async function GET(): Promise<Response> {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
  try {
    return NextResponse.json(await getRentalService().overview(user.id), { headers: { 'cache-control': 'no-store' } });
  } catch (error) {
    return rentalErrorResponse(error);
  }
}
