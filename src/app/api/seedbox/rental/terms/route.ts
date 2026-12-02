/**
 * POST /api/seedbox/rental/terms { version }: accept the seedbox rental terms.
 * The version must be the current one, so nobody accepts wording they did not see.
 */

import { NextRequest, NextResponse } from 'next/server';
import { getCurrentUser } from '@/lib/auth';
import { getRentalService, rentalErrorResponse } from '@/lib/seedbox/rental/service';

export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest): Promise<Response> {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
  const body = (await request.json().catch(() => ({}))) as { version?: unknown };
  try {
    await getRentalService().acceptTerms(user.id, body.version);
    return NextResponse.json({ ok: true });
  } catch (error) {
    return rentalErrorResponse(error);
  }
}
