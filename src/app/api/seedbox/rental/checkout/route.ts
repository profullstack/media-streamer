/**
 * POST /api/seedbox/rental/checkout { gb, blockchain? }: buy a prepaid GB pack.
 * Answers the CoinPay payment URL. The one CoinPay webhook credits the balance
 * (metadata.type = seedbox_gb).
 */

import { NextRequest, NextResponse } from 'next/server';
import { getCurrentUser } from '@/lib/auth';
import { getRentalService, rentalErrorResponse } from '@/lib/seedbox/rental/service';

export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest): Promise<Response> {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
  const body = (await request.json().catch(() => ({}))) as { gb?: unknown; blockchain?: unknown };
  try {
    const out = await getRentalService().checkout(user.id, {
      gb: body.gb,
      blockchain: body.blockchain,
      origin: request.nextUrl.origin,
    });
    return NextResponse.json(out);
  } catch (error) {
    return rentalErrorResponse(error);
  }
}
