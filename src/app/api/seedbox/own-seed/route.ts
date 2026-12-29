/**
 * @route GET  /api/seedbox/own-seed: the boxes this account may seed its own files on.
 * @route POST /api/seedbox/own-seed: start, or pick back up, an upload of a torrent made on this device.
 *
 * Free and with no time limit: the box is the member's own (an admin's also
 * include our pool). See src/lib/seedbox/own-seed.ts.
 */
import { NextRequest, NextResponse } from 'next/server';
import { getCurrentUser } from '@/lib/auth';
import { ownSeed } from '@/lib/seedbox/own-seed';
import { json, refused } from '@/lib/seedbox/own-seed-route';
import { withVaultErrors } from '@/lib/vault/route';

export const dynamic = 'force-dynamic';

async function handleGET(): Promise<NextResponse> {
  const user = await getCurrentUser();
  if (!user) return json({ error: 'Authentication required' }, 401);
  try {
    const targets = await ownSeed().targetsFor(user.id);
    // Names only: never a URL or a token.
    return json({ targets: targets.map((target) => ({ id: target.id, label: target.label, kind: target.kind })) });
  } catch (error) {
    return refused(error);
  }
}

async function handlePOST(request: NextRequest): Promise<NextResponse> {
  const user = await getCurrentUser();
  if (!user) return json({ error: 'Authentication required' }, 401);
  try {
    const body = (await request.json().catch(() => ({}))) as { torrent?: unknown; target?: unknown };
    const opened = await ownSeed().open(user.id, body.torrent, typeof body.target === 'string' ? body.target : null);
    return json({ ...opened, api: `/api/seedbox/own-seed/${opened.targetId}/${opened.view.infohash}` });
  } catch (error) {
    return refused(error);
  }
}

export const GET = withVaultErrors(handleGET);
export const POST = withVaultErrors(handlePOST);
