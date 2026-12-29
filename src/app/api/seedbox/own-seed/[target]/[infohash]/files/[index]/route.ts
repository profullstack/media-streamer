/**
 * @route PUT /api/seedbox/own-seed/[target]/[infohash]/files/[index]?offset=n: one chunk of one file.
 *
 * Raw bytes, a few megabytes a request, relayed to the member's own box and
 * never written here. A refusal from the box carries `have`, how much of the
 * file it holds, so the browser carries on from there.
 */
import { NextRequest, NextResponse } from 'next/server';
import { getCurrentUser } from '@/lib/auth';
import { MAX_CHUNK_BYTES, ownSeed } from '@/lib/seedbox/own-seed';
import { INFOHASH, TARGET, json, refused } from '@/lib/seedbox/own-seed-route';
import { withVaultErrors } from '@/lib/vault/route';

export const dynamic = 'force-dynamic';

async function handlePUT(
  request: NextRequest,
  { params }: { params: Promise<{ target: string; infohash: string; index: string }> }
): Promise<NextResponse> {
  const user = await getCurrentUser();
  if (!user) return json({ error: 'Authentication required' }, 401);
  const { target, infohash, index } = await params;
  if (!TARGET.test(target) || !INFOHASH.test(infohash)) return json({ error: 'No such upload' }, 404);
  if (Number(request.headers.get('content-length') ?? 0) > MAX_CHUNK_BYTES) return json({ error: 'That chunk is too large' }, 413);
  const offset = request.nextUrl.searchParams.get('offset') ?? '';
  if (!/^\d{1,16}$/.test(offset) || !/^\d{1,6}$/.test(index)) return json({ error: 'A chunk names its file and where it starts' }, 400);
  try {
    const sent = await ownSeed().putChunk(user.id, target, infohash, Number(index), Number(offset), await request.arrayBuffer());
    if (sent.ok) return json({ ok: true, have: sent.have });
    return json({ error: sent.error, ...(sent.have !== undefined ? { have: sent.have } : {}) }, sent.status);
  } catch (error) {
    return refused(error);
  }
}

export const PUT = withVaultErrors(handlePUT);
