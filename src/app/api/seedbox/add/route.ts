/**
 * POST /api/seedbox/add — hand the seedbox a torrent by hand.
 *
 * Everything else that reaches a seedbox comes from the index: you find a
 * torrent on the site and press send. This is the other way in, for content the
 * index has never seen — your own release, something a friend sent you, a
 * .torrent file on your disk.
 *
 * Two shapes of input, one path out. A magnet goes straight through. A .torrent
 * is read for its infohash, name and announce list and turned into a magnet,
 * which is what every seedbox transport already speaks — so this adds a way in
 * without adding a second way to send.
 */

import { NextRequest, NextResponse } from 'next/server';

import { getCurrentUser } from '@/lib/auth';
import { type SeedboxTransport } from '@/lib/seedbox';
import { toMagnet } from '@/lib/seedbox/magnet-input';
import { sendToAccountSeedbox } from '@/lib/seedbox/dispatch';
import { MAX_TORRENT_BYTES, magnetFor, readTorrent } from '@/lib/seedbox/torrent-file';
import { withVaultErrors } from '@/lib/vault/route';

interface AddBody {
  magnet?: unknown;
  torrent?: unknown;
  name?: unknown;
  seedboxId?: unknown;
  transport?: unknown;
}

function isTransport(value: unknown): value is SeedboxTransport {
  return value === 'http' || value === 'ssh';
}

/**
 * The uploaded .torrent, as bytes.
 *
 * A data: URI prefix is stripped because that is what FileReader.readAsDataURL
 * hands the browser, and making the client remember to remove it is a bug
 * waiting to be written once per caller. Buffer.from ignores characters it
 * cannot decode rather than throwing, so the length check is what separates a
 * real upload from a pasted sentence.
 */
function decodeTorrent(value: unknown): Buffer | null {
  if (typeof value !== 'string') return null;
  const base64 = value.replace(/^data:[^,]*,/, '').trim();
  if (!base64) return null;
  // 4 base64 chars per 3 bytes; refuse before allocating rather than after.
  if (base64.length > Math.ceil((MAX_TORRENT_BYTES * 4) / 3)) return null;
  const bytes = Buffer.from(base64, 'base64');
  return bytes.length > 0 ? bytes : null;
}

async function handlePOST(request: NextRequest): Promise<NextResponse> {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
  }

  const body = (await request.json().catch(() => ({}))) as AddBody;
  const seedboxId = typeof body.seedboxId === 'string' && body.seedboxId ? body.seedboxId : null;

  let magnet: string;
  let name = typeof body.name === 'string' ? body.name.trim() : '';

  const uploaded = decodeTorrent(body.torrent);
  if (uploaded) {
    const summary = readTorrent(uploaded);
    if (!summary) {
      return NextResponse.json(
        { error: "That file isn't a readable .torrent" },
        { status: 400 }
      );
    }
    magnet = magnetFor(summary);
    // The torrent's own name beats anything the form guessed from a filename.
    name = summary.name;
  } else {
    // A magnet link, or just the infohash: a hash is the torrent, and the magnet
    // for it (with trackers) is built here (src/lib/seedbox/magnet-input.ts).
    const pasted = toMagnet(body.magnet);
    if (!pasted) {
      return NextResponse.json(
        { error: 'Paste a magnet link or an infohash, or choose a .torrent file' },
        { status: 400 }
      );
    }
    magnet = pasted;
  }

  // One box: the one this account already has the torrent on, else the one
  // named here, else any of the account's boxes at random (src/lib/seedbox/dispatch.ts).
  const transport = isTransport(body.transport) ? body.transport : undefined;
  const sent = await sendToAccountSeedbox({ accountId: user.id, magnet, name, transport, seedboxId });
  return NextResponse.json(sent.status === 200 ? { ...sent.body, name, magnet } : sent.body, { status: sent.status });
}

export const POST = withVaultErrors(handlePOST);
