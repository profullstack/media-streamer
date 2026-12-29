/**
 * @route GET /api/seedbox/own-seed/[target]/[infohash]: where an upload to one's own box stands,
 * and once it seeds, which of the account's other boxes have the torrent too.
 */
import { NextRequest, NextResponse } from 'next/server';
import { getCurrentUser } from '@/lib/auth';
import { ownSeed } from '@/lib/seedbox/own-seed';
import { INFOHASH, TARGET, json, refused } from '@/lib/seedbox/own-seed-route';
import { withVaultErrors } from '@/lib/vault/route';

export const dynamic = 'force-dynamic';

async function handleGET(_request: NextRequest, { params }: { params: Promise<{ target: string; infohash: string }> }): Promise<NextResponse> {
  const user = await getCurrentUser();
  if (!user) return json({ error: 'Authentication required' }, 401);
  const { target, infohash } = await params;
  if (!TARGET.test(target) || !INFOHASH.test(infohash)) return json({ error: 'No such upload' }, 404);
  try {
    return json(await ownSeed().view(user.id, target, infohash));
  } catch (error) {
    return refused(error);
  }
}

export const GET = withVaultErrors(handleGET);
