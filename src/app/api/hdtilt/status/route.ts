/**
 * GET /api/hdtilt/status
 *
 * Lightweight connection state for the /live-tv UI. Never returns tokens.
 * - enabled: whether hdtilt connect is configured on this server
 * - connected: whether the signed-in user has a stored hdtilt connection
 * - connectedAt / lastSyncedAt: for display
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

  const acct = await getHdtiltAccount(userId);
  return NextResponse.json({
    enabled,
    connected: acct !== null,
    connectedAt: acct?.connectedAt ?? null,
    lastSyncedAt: acct?.lastSyncedAt ?? null,
  });
}
