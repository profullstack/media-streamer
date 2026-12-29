/**
 * @route GET  /api/openswarm/uploads/[offerId]: where the upload for a request stands.
 * @route POST /api/openswarm/uploads/[offerId]: keep the .torrent for a request posted without one.
 *
 * For the member whose key signed the offer, and nobody else: to any other
 * account the offer answers like one that does not exist. The rules (paid,
 * within its term, something our seedboxes take) are in
 * src/lib/openswarm/uploads/service.ts.
 */
import { NextRequest } from 'next/server';
import { getCurrentUser } from '@/lib/auth';
import { body, failed, json } from '@/lib/openswarm/route-helpers';
import { uploads } from '@/lib/openswarm/uploads/service';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ offerId: string }> };

export async function GET(_request: NextRequest, { params }: Context) {
  const user = await getCurrentUser();
  if (!user) return json({ error: 'Authentication required' }, 401);
  try {
    const { offerId } = await params;
    return json(await uploads().view(user.id, decodeURIComponent(offerId)));
  } catch (error) {
    return failed(error);
  }
}

export async function POST(request: NextRequest, { params }: Context) {
  const user = await getCurrentUser();
  if (!user) return json({ error: 'Authentication required' }, 401);
  try {
    const { offerId } = await params;
    const input = await body<{ torrent?: unknown }>(request);
    return json(await uploads().registerTorrent(user.id, decodeURIComponent(offerId), input.torrent));
  } catch (error) {
    return failed(error);
  }
}
