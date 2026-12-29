/**
 * @route PUT /api/openswarm/uploads/[offerId]/files/[index]?offset=n: one chunk of one file.
 *
 * The body is the raw bytes, a few megabytes at a time (CHUNK_BYTES): small
 * enough to hold in memory here and to pass every body limit on the way, so
 * nothing is ever written to this machine's disk. The site only relays; the
 * bytes land on the seedbox that holds the request.
 *
 * A refusal from the seedbox (a gap, a chunk past the end of the file) comes
 * back with `have`, how much of the file it holds, so the browser carries on
 * from there.
 */
import { NextRequest } from 'next/server';
import { getCurrentUser } from '@/lib/auth';
import { failed, json } from '@/lib/openswarm/route-helpers';
import { MAX_CHUNK_BYTES, uploads } from '@/lib/openswarm/uploads/service';

export const dynamic = 'force-dynamic';

export async function PUT(request: NextRequest, { params }: { params: Promise<{ offerId: string; index: string }> }) {
  const user = await getCurrentUser();
  if (!user) return json({ error: 'Authentication required' }, 401);
  try {
    const { offerId, index } = await params;
    // Refuse an oversized body by its own word before reading any of it.
    if (Number(request.headers.get('content-length') ?? 0) > MAX_CHUNK_BYTES) return json({ error: 'That chunk is too large' }, 413);
    const offset = request.nextUrl.searchParams.get('offset') ?? '';
    if (!/^\d{1,16}$/.test(offset) || !/^\d{1,6}$/.test(index)) return json({ error: 'A chunk names its file and where it starts' }, 400);
    const bytes = await request.arrayBuffer();
    const sent = await uploads().putChunk(user.id, decodeURIComponent(offerId), Number(index), Number(offset), bytes);
    if (sent.ok) return json({ ok: true, have: sent.have });
    return json({ error: sent.error, ...(sent.have !== undefined ? { have: sent.have } : {}) }, sent.status);
  } catch (error) {
    return failed(error);
  }
}
