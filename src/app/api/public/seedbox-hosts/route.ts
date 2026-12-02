/**
 * GET /api/public/seedbox-hosts: our own seedbox capacity for rent, per GB.
 *
 * Public: label, region, per-GB price, free space and whether it is open. No URL,
 * no env name, nothing about content. Shown on /seedboxes and /features in place of
 * the old third-party server offers.
 */

import { NextResponse } from 'next/server';
import { getRentalService } from '@/lib/seedbox/rental/service';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(): Promise<Response> {
  try {
    const hosts = await getRentalService().publicHosts();
    return NextResponse.json({ hosts }, { headers: { 'cache-control': 'public, max-age=60' } });
  } catch {
    return NextResponse.json({ hosts: [] }, { status: 200, headers: { 'cache-control': 'no-store' } });
  }
}
