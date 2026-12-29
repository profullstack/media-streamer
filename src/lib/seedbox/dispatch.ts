/**
 * Send a torrent to ONE of an account's seedboxes, and remember which.
 *
 * Both ways in use this: the Add tab (a pasted magnet or an uploaded .torrent)
 * and "Send to seedbox" on a torrent page. Neither used to agree on the target:
 * the Add tab took an optional box and the torrent page always used the default,
 * so an account with two boxes had no way to use the second one from the index.
 *
 * Now: the box is the one the account already has this torrent on, else the one
 * the owner named, else any of them at random (./locations.ts). One box per
 * torrent, never a second copy.
 */

import { loadAllSeedboxes, type LoadedSeedbox } from './account-config';
import { availableTransports, type SeedboxTransport } from './config';
import type { SendResult } from './http-transport';
import { chooseSeedbox, infohashOf, supabaseLocationRepo, type LocationRepo } from './locations';
import { sendTorrentToSeedbox } from './send';

export interface DispatchInput {
  accountId: string;
  magnet: string;
  name: string;
  transport?: SeedboxTransport;
  /** The box the owner picked, when they picked one. */
  seedboxId?: string | null;
}

export interface DispatchOutcome {
  status: number;
  body: Record<string, unknown>;
}

export interface DispatchDeps {
  loadAll: (accountId: string) => Promise<LoadedSeedbox[]>;
  locations: LocationRepo;
  send: (
    magnet: string,
    name: string,
    transport: SeedboxTransport | undefined,
    config: LoadedSeedbox['config']
  ) => Promise<SendResult>;
  random: () => number;
}

const defaults: DispatchDeps = {
  loadAll: loadAllSeedboxes,
  locations: supabaseLocationRepo,
  send: (magnet, name, transport, config) => sendTorrentToSeedbox(magnet, name, transport, config),
  random: Math.random,
};

export async function sendToAccountSeedbox(
  input: DispatchInput,
  deps: DispatchDeps = defaults
): Promise<DispatchOutcome> {
  // Only boxes that can take a send: a files-only box can play, not download.
  const boxes = (await deps.loadAll(input.accountId)).filter((b) => availableTransports(b.config).length > 0);
  if (boxes.length === 0) {
    return { status: 403, body: { error: 'No seedbox is connected. Add one in Seedboxes → Setup.' } };
  }

  const infohash = infohashOf(input.magnet);
  // The list is a convenience on top of the send. If it cannot be read (say the
  // table is not there yet on this deploy), the send still goes ahead.
  const existing = infohash ? await deps.locations.get(input.accountId, infohash).catch(() => null) : null;

  const choice = chooseSeedbox({ boxes, existing, requestedId: input.seedboxId, random: deps.random });
  if (!choice) {
    return { status: 404, body: { error: 'That seedbox is not connected to this account.' } };
  }
  const seedbox = { id: choice.box.id, name: choice.box.name };

  const result = await deps.send(input.magnet, input.name, input.transport, choice.box.config);
  if (!result.ok) {
    return { status: 502, body: { error: result.message, transport: result.transport, seedbox } };
  }

  if (infohash) {
    await deps.locations
      .put({ accountId: input.accountId, infohash, seedboxId: choice.box.id, name: input.name || null })
      .catch((error: unknown) => {
        console.error('[seedbox] could not record where a torrent went', error instanceof Error ? error.message : error);
      });
  }

  return {
    status: 200,
    body: {
      success: true,
      transport: result.transport,
      message: result.message,
      seedbox,
      // True when the account already had this torrent there: nothing was duplicated.
      already: choice.already,
    },
  };
}
