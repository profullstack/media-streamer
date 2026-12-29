/**
 * @route GET /api/seedbox/own-seed/overview: every box this account may use, and what is on each.
 *
 * A member's own connected boxes; an admin's also include our pool. Names and
 * torrent states only, never a URL or a token.
 */
import { NextResponse } from 'next/server';
import { getCurrentUser } from '@/lib/auth';
import { ownSeed } from '@/lib/seedbox/own-seed';
import { json, refused } from '@/lib/seedbox/own-seed-route';
import { withVaultErrors } from '@/lib/vault/route';

export const dynamic = 'force-dynamic';

async function handleGET(): Promise<NextResponse> {
  const user = await getCurrentUser();
  if (!user) return json({ error: 'Authentication required' }, 401);
  try {
    return json({ boxes: await ownSeed().overview(user.id) });
  } catch (error) {
    return refused(error);
  }
}

export const GET = withVaultErrors(handleGET);
