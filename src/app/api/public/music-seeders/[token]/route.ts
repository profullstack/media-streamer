/**
 * One paid seeder, by its private token.
 *   GET                        what we last saw, and the money
 *   POST {"action":"check"}    look now (earns nothing)
 *   POST {"action":"here"}     run ON the machine that seeds: its address is the one we check.
 *                              An empty body means this, so `curl -X POST <url>` is enough.
 *   POST {"action":"stop"}     leave
 */
import { NextRequest, NextResponse } from 'next/server';
import { claimHere, leaveSeeder, probeNow, seederStatus } from '@/lib/own-music/seeders';
import { seederFailure } from '@/lib/own-music/seeders/answer';
import { callerIp } from '@/lib/own-music/seeders/rules';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

type Params = { params: Promise<{ token: string }> };
const fresh = { headers: { 'cache-control': 'no-store' } };

export async function GET(_request: NextRequest, { params }: Params): Promise<NextResponse> {
  try {
    return NextResponse.json(await seederStatus((await params).token), fresh);
  } catch (error) {
    return seederFailure(error);
  }
}

export async function POST(request: NextRequest, { params }: Params): Promise<NextResponse> {
  try {
    const { token } = await params;
    const body = (await request.json().catch(() => null)) as {
      action?: unknown;
    } | null;
    const action = body?.action ?? 'here';
    if (action === 'check') return NextResponse.json(await probeNow(token), fresh);
    if (action === 'here') await claimHere(token, callerIp(request.headers));
    else if (action === 'stop') await leaveSeeder(token);
    else return NextResponse.json({ error: 'Unknown action' }, { status: 400 });
    return NextResponse.json(await seederStatus(token), fresh);
  } catch (error) {
    return seederFailure(error);
  }
}
