/**
 * POST /api/hdtilt/disconnect
 *
 * Revoke the stored hdtilt access token (best effort) and delete the row.
 * Playlists already imported are left in place; the user can remove them on
 * /live-tv like any other playlist.
 */

import { NextRequest, NextResponse } from 'next/server';
import { getUserIdFromRequest } from '@/lib/youtube/request-auth';
import { hdtiltConfig, getHdtiltAccount, deleteHdtiltAccount, revoke } from '@/lib/hdtilt';

export async function POST(request: NextRequest): Promise<Response> {
  const userId = await getUserIdFromRequest(request);
  if (!userId) {
    return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
  }

  try {
    const cfg = hdtiltConfig();
    const acct = await getHdtiltAccount(userId);
    if (acct && cfg) {
      await revoke(cfg, acct.accessToken);
    }
    await deleteHdtiltAccount(userId);
    return NextResponse.json({ ok: true });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'hdtilt disconnect failed';
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
