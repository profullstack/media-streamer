/**
 * GET /api/hdtilt/status
 *
 * Lightweight connection state for the /live-tv UI. Never returns tokens.
 * - enabled: whether hdtilt connect is configured on this server
 * - connected: whether the signed-in user has a stored hdtilt connection
 * - connectedAt / lastSyncedAt: for display
 *
 * The account read is best-effort: if it fails (e.g. a transient DB error, or a
 * stale PostgREST schema cache right after the migration before a `NOTIFY pgrst,
 * 'reload schema'`), we still answer 200 with connected:false rather than 500.
 * A 500 here makes the /live-tv client hide the whole control, which turns a
 * recoverable blip into "there is no way to connect hdtilt at all" -- the
 * failure mode this endpoint exists to avoid. Showing the Connect button is the
 * safe default: at worst an already-connected user is briefly offered to
 * reconnect, which the next successful read corrects.
 */

import { NextRequest, NextResponse } from 'next/server';
import { getUserIdFromRequest } from '@/lib/youtube/request-auth';
import { hdtiltConfig, getHdtiltAccount } from '@/lib/hdtilt';

export async function GET(request: NextRequest): Promise<Response> {
  const enabled = hdtiltConfig() !== null;

  const userId = await getUserIdFromRequest(request);
  if (!userId) {
    return NextResponse.json({ enabled, connected: false });
  }

  try {
    const acct = await getHdtiltAccount(userId);
    return NextResponse.json({
      enabled,
      connected: acct !== null,
      connectedAt: acct?.connectedAt ?? null,
      lastSyncedAt: acct?.lastSyncedAt ?? null,
    });
  } catch (err) {
    console.error('[hdtilt] status: account read failed, reporting disconnected', err);
    return NextResponse.json({ enabled, connected: false });
  }
}
