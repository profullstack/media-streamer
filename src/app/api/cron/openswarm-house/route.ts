/**
 * POST /api/cron/openswarm-house
 *
 * One pass of the house seeder (src/lib/openswarm/house): honour due claims,
 * take leases the house policy allows, place them on our seedboxes, verify and
 * report each proof period, and clean up leases that are over. Then one pass of
 * src/lib/seedbox/copies, which has every box seed what any of them seeds. Answers a small
 * JSON summary of what the pass did.
 *
 * Called on a schedule with `Authorization: Bearer $CRON_SECRET`, the same
 * secret and header as /api/cron/expire-subscriptions. One difference: that
 * route is open when CRON_SECRET is unset. This one moves money on the hub's
 * books and adds torrents to production hosts, so without the secret it
 * answers 503 and does nothing.
 *
 * A pass is cheap when there is nothing to do, and a period's verdict is only
 * reported once, so the schedule can be as frequent as every few minutes. It
 * should be: a download that turns out larger than its offer declared is
 * stopped by the next pass, not before.
 */
import { timingSafeEqual } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { houseTick } from '@/lib/openswarm/house';
import { copiesTick } from '@/lib/seedbox/copies';
import { seederTick } from '@/lib/own-music/seeders';
import { processEnv } from '@/lib/seedbox/rental/hosts';

export const dynamic = 'force-dynamic';

function sameSecret(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  const secret = processEnv('CRON_SECRET')?.trim();
  if (!secret) return NextResponse.json({ error: 'CRON_SECRET is not set' }, { status: 503 });
  if (!sameSecret(request.headers.get('authorization') ?? '', `Bearer ${secret}`)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const summary = await houseTick();
    if (summary.ran) console.log('[openswarm-house]', JSON.stringify(summary));
    // After the house, so what it just placed or let go is what gets copied or taken off.
    // Its own failure: the house pass above has already happened and is reported.
    const copies = await copiesTick().catch((error: unknown) => {
      console.error('[seedbox-copies] pass failed:', error instanceof Error ? error.message : error);
      return null;
    });
    if (copies && (copies.added || copies.removed || copies.errors.length)) console.log('[seedbox-copies]', JSON.stringify(copies));
    // Strangers we pay to seed our own music (src/lib/own-music/seeders).
    const seeders = await seederTick().catch((error: unknown) => {
      console.error('[music-seeders] pass failed:', error instanceof Error ? error.message : error);
      return null;
    });
    if (seeders && (seeders.checked || seeders.paid || seeders.errors.length)) console.log('[music-seeders]', JSON.stringify(seeders));
    return NextResponse.json({ ok: true, ...summary, copies, seeders, timestamp: new Date().toISOString() });
  } catch (error) {
    console.error('[openswarm-house] tick failed:', error instanceof Error ? error.message : error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
