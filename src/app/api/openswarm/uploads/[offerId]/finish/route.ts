/**
 * @route POST /api/openswarm/uploads/[offerId]/finish: every file is uploaded, seed it.
 *
 * The seedbox adds the torrent over the files it was sent, checks every piece
 * against the .torrent and seeds. Refused (409) while any file is short.
 */
import { NextRequest } from 'next/server';
import { getCurrentUser } from '@/lib/auth';
import { failed, json } from '@/lib/openswarm/route-helpers';
import { uploads } from '@/lib/openswarm/uploads/service';

export const dynamic = 'force-dynamic';

export async function POST(_request: NextRequest, { params }: { params: Promise<{ offerId: string }> }) {
  const user = await getCurrentUser();
  if (!user) return json({ error: 'Authentication required' }, 401);
  try {
    const { offerId } = await params;
    return json(await uploads().finish(user.id, decodeURIComponent(offerId)));
  } catch (error) {
    return failed(error);
  }
}
