/**
 * POST /api/hdtilt/sync
 *
 * Re-pull the signed-in user's hdtilt library into their IPTV playlists.
 */

import { NextRequest, NextResponse } from 'next/server';
import { getUserIdFromRequest } from '@/lib/youtube/request-auth';
import { hdtiltConfig, pullHdtiltLibrary } from '@/lib/hdtilt';

export async function POST(request: NextRequest): Promise<Response> {
  if (!hdtiltConfig()) {
    return NextResponse.json({ error: 'hdtilt connect is off' }, { status: 503 });
  }

  const userId = await getUserIdFromRequest(request);
  if (!userId) {
    return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
  }

  try {
    const result = await pullHdtiltLibrary(userId);
    return NextResponse.json({ ok: true, ...result });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'hdtilt sync failed';
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
