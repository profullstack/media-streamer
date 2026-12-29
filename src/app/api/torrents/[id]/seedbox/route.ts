import { NextRequest, NextResponse } from 'next/server';

import { getCurrentUser } from '@/lib/auth';
import {
  availableTransports,
  getSeedboxAccess,
  isValidMagnet,
  loadAllSeedboxes,
  type SeedboxTransport,
} from '@/lib/seedbox';
import { sendToAccountSeedbox } from '@/lib/seedbox/dispatch';
import { withVaultErrors } from '@/lib/vault/route';

interface SendToSeedboxBody {
  magnet?: unknown;
  name?: unknown;
  transport?: unknown;
  /** The box to use, when the account has several and the owner picked one. */
  seedboxId?: unknown;
}

function isTransport(value: unknown): value is SeedboxTransport {
  return value === 'http' || value === 'ssh';
}

/**
 * GET — report what the current account can do with its connected seedbox (which
 * transports are configured + the SSH public key). Used by the UI to decide
 * whether to show the "Send to seedbox" controls. The config is per-account and
 * shared to every profile under it; a logged-out user simply gets nothing.
 */
async function handleGET(): Promise<NextResponse> {
  const user = await getCurrentUser();
  // Any box that can take a send counts, not just the default: with two boxes
  // and a play-only default, the button used to stay hidden.
  const boxes = user ? await loadAllSeedboxes(user.id) : [];
  const config = (boxes.find((b) => availableTransports(b.config).length > 0) ?? boxes[0])?.config ?? null;
  const access = await getSeedboxAccess(config);
  return NextResponse.json(access, { status: 200 });
}

/**
 * POST — push a magnet to the account's seedbox over the chosen transport.
 * Requires the account to have connected a seedbox (fails closed otherwise).
 */
async function handlePOST(request: NextRequest): Promise<NextResponse> {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
  }

  const body = (await request.json().catch(() => ({}))) as SendToSeedboxBody;
  if (!isValidMagnet(body.magnet)) {
    return NextResponse.json({ error: 'A valid magnet link is required' }, { status: 400 });
  }

  const transport = isTransport(body.transport) ? body.transport : undefined;
  const name = typeof body.name === 'string' ? body.name : '';
  const seedboxId = typeof body.seedboxId === 'string' && body.seedboxId ? body.seedboxId : null;

  // One box: where the account already has this torrent, else the one named,
  // else any of the account's boxes at random (src/lib/seedbox/dispatch.ts).
  const sent = await sendToAccountSeedbox({ accountId: user.id, magnet: body.magnet.trim(), name, transport, seedboxId });
  return NextResponse.json(sent.body, { status: sent.status });
}

export const GET = withVaultErrors(handleGET);
export const POST = withVaultErrors(handlePOST);
