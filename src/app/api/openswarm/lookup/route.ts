/**
 * GET /api/openswarm/lookup?q=<magnet link or infohash>
 *
 * What the site already knows about a torrent: its name, size and file count,
 * from our index, the DHT crawl, or a seedbox of ours that holds it
 * (src/lib/seedbox/torrent-lookup.ts). The hire form calls this as soon as a
 * magnet or a hash is pasted, so nobody types a size we already have.
 *
 * Signed-in members only, and it answers for exactly the hash it was given: it
 * is not a search and cannot be used to list anything.
 */
import { NextRequest } from 'next/server';

import { getCurrentUser } from '@/lib/auth';
import { json, failed } from '@/lib/openswarm/route-helpers';
import { toMagnet } from '@/lib/seedbox/magnet-input';
import { parseMagnet } from '@/lib/seedbox/shares/magnet';
import { lookupTorrent } from '@/lib/seedbox/torrent-lookup';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  const user = await getCurrentUser();
  if (!user) return json({ error: 'Authentication required' }, 401);
  try {
    const pasted = toMagnet(new URL(request.url).searchParams.get('q'));
    const magnet = pasted ? parseMagnet(pasted) : null;
    if (!magnet) return json({ error: 'Paste a magnet link or an infohash' }, 400);
    const found = await lookupTorrent(magnet.infohash);
    return json(
      found
        ? { found: true, infohash: found.infohash, name: magnet.name ?? found.name, sizeBytes: found.sizeBytes, fileCount: found.fileCount, source: found.source }
        : { found: false, infohash: magnet.infohash, name: magnet.name }
    );
  } catch (error) {
    return failed(error);
  }
}
