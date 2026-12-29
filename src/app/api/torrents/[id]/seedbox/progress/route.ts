import { NextRequest, NextResponse } from 'next/server';

import { getCurrentUser } from '@/lib/auth';
import { loadAllSeedboxes } from '@/lib/seedbox';
import { supabaseLocationRepo } from '@/lib/seedbox/locations';
import { findTorrentProgress } from '@/lib/seedbox/progress';
import { withVaultErrors } from '@/lib/vault/route';

// Report torlink download progress for a torrent the account sent to one of its
// seedboxes. Proxies torlink's authenticated `GET <serve>/status` (keeps the token
// server-side) and matches the download by infohash. torlink's /status returns
// { downloads: [{ id=infohash, name, status, progress(0-1), peers, speed }],
//   seeds: [...] }; a completed torrent shows status "seeding" or moves to seeds.

export const dynamic = 'force-dynamic';

async function handleGET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
  await params; // route param unused; progress is keyed by infohash query
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
  }

  const infohash = (request.nextUrl.searchParams.get('infohash') ?? '').toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(infohash)) {
    return NextResponse.json({ error: 'A valid infohash is required' }, { status: 400 });
  }

  // Whichever of the account's boxes has it: the one the list names first, then
  // the rest (src/lib/seedbox/progress.ts). `id` is the box the send answered with.
  const result = await findTorrentProgress({
    accountId: user.id,
    infohash,
    boxes: await loadAllSeedboxes(user.id),
    locations: supabaseLocationRepo,
    requestedId: request.nextUrl.searchParams.get('id'),
  });
  return NextResponse.json(result, { status: 200, headers: { 'Cache-Control': 'no-store' } });
}

export const GET = withVaultErrors(handleGET);
