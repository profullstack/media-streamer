/**
 * @route GET /api/torrents/:id/peers: every peer we can name in this torrent's swarm, our
 * own seedboxes first. Members see which are ours; only admins see full addresses.
 */
import { NextRequest, NextResponse } from 'next/server';
import { requestAccess } from '@/lib/admin-gate';
import { DEFAULT_MAGNET_TRACKERS } from '@/lib/seedbox/magnet-input';
import { getTorrentById, getTorrentByInfohash } from '@/lib/supabase';
import { peersOf, withoutAddresses } from '@/lib/torrent-peers';

export const dynamic = 'force-dynamic';

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const INFOHASH = /^[0-9a-f]{40}$/i;
const MAX_TRACKERS = 12;
const fresh = { headers: { 'cache-control': 'no-store' } };

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }): Promise<NextResponse> {
  const access = await requestAccess(request.cookies, request.headers.get('authorization'));
  if (!access.member) return NextResponse.json({ error: 'Sign in to see peers' }, { status: 401, ...fresh });
  const { id } = await params;
  try {
    const torrent = UUID.test(id) ? await getTorrentById(id) : INFOHASH.test(id) ? await getTorrentByInfohash(id.toLowerCase()) : null;
    if (!torrent) return NextResponse.json({ error: 'Torrent not found' }, { status: 404, ...fresh });
    const named = new URLSearchParams(torrent.magnet_uri.replace(/^magnet:\?/i, '')).getAll('tr');
    const report = await peersOf({
      infohash: torrent.infohash.toLowerCase(),
      pieces: torrent.piece_length ? Math.ceil(torrent.total_size / torrent.piece_length) : 0,
      trackers: [...new Set([...named, ...DEFAULT_MAGNET_TRACKERS])].slice(0, MAX_TRACKERS),
    });
    return NextResponse.json(access.admin ? report : withoutAddresses(report), fresh);
  } catch (error) {
    console.error('[torrent-peers]', error instanceof Error ? error.message : error);
    return NextResponse.json({ error: 'Could not read the peers' }, { status: 500, ...fresh });
  }
}
