/**
 * @route POST /api/public/music-seeders: sign up to be paid for seeding our own music.
 * No account. Answers a private token: whoever holds it can see and stop the seeder.
 */
import { NextRequest, NextResponse } from 'next/server';
import { joinSeeder } from '@/lib/own-music/seeders';
import { callerIp, readJoin } from '@/lib/own-music/seeders/rules';
import { seederFailure } from '@/lib/own-music/seeders/answer';

export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest): Promise<NextResponse> {
  try {
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const input = readJoin(body);
    if (typeof input === 'string') return NextResponse.json({ error: input }, { status: 400 });
    return NextResponse.json(await joinSeeder(input, callerIp(request.headers), body?.here === true), { status: 201 });
  } catch (error) {
    return seederFailure(error);
  }
}
