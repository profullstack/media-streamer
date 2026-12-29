/**
 * @route POST /api/seedbox/own-seed/[target]/[infohash]/finish: every file is uploaded.
 *
 * The box seeds the torrent with no time limit, and every other box the
 * account may use is handed the .torrent (in the body, because nothing about
 * an upload is kept on our side) to copy it from the first.
 */
import { NextRequest, NextResponse } from 'next/server';
import { getCurrentUser } from '@/lib/auth';
import { ownSeed } from '@/lib/seedbox/own-seed';
import { INFOHASH, TARGET, json, refused } from '@/lib/seedbox/own-seed-route';
import { withVaultErrors } from '@/lib/vault/route';

export const dynamic = 'force-dynamic';

async function handlePOST(request: NextRequest, { params }: { params: Promise<{ target: string; infohash: string }> }): Promise<NextResponse> {
  const user = await getCurrentUser();
  if (!user) return json({ error: 'Authentication required' }, 401);
  const { target, infohash } = await params;
  if (!TARGET.test(target) || !INFOHASH.test(infohash)) return json({ error: 'No such upload' }, 404);
  try {
    const body = (await request.json().catch(() => ({}))) as { torrent?: unknown };
    return json(await ownSeed().finish(user.id, target, infohash, body.torrent));
  } catch (error) {
    return refused(error);
  }
}

export const POST = withVaultErrors(handlePOST);
