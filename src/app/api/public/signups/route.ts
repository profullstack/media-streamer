/**
 * GET /api/public/signups -> { open: boolean }
 *
 * Whether anyone may create an account without an invite right now (src/lib/open-signups.ts,
 * an /admin switch). Public: /invite-only and /signup ask it for a signed-out visitor, who
 * the members gate turns away from /api/invites. It says nothing else.
 */

import { NextResponse } from 'next/server';
import { signupsOpen } from '@/lib/open-signups';

export const dynamic = 'force-dynamic';

export async function GET(): Promise<NextResponse> {
  return NextResponse.json({ open: await signupsOpen() }, { headers: { 'cache-control': 'no-store' } });
}
