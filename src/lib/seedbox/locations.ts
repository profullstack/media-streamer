/**
 * Which of an account's seedboxes holds which torrent.
 *
 * An account can connect several seedboxes. A send goes to ONE of them: the one
 * the owner named, else one picked at random, so nobody has to think about
 * where things go and the boxes fill evenly. Torrents are not mirrored: a
 * torrent the account already has stays where it is and is not sent to a second
 * box. This table is that list (account, infohash) -> seedbox, and everything
 * that used to assume "the default box" (progress, playback) asks it instead.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import { createServerClient } from '@/lib/supabase';
import { parseMagnet } from './shares/magnet';

const TABLE = 'account_seedbox_torrents';

export interface TorrentLocation {
  accountId: string;
  infohash: string;
  seedboxId: string;
  name: string | null;
}

export interface LocationRepo {
  get(accountId: string, infohash: string): Promise<TorrentLocation | null>;
  /** Insert, or move the row to this seedbox when it already exists. */
  put(location: TorrentLocation): Promise<void>;
  remove(accountId: string, infohash: string): Promise<void>;
}

// The table is newer than the generated types; the rental repository does the same.
function db(): SupabaseClient {
  return createServerClient() as unknown as SupabaseClient;
}

export const supabaseLocationRepo: LocationRepo = {
  async get(accountId, infohash) {
    const { data, error } = await db()
      .from(TABLE)
      .select('account_id, infohash, seedbox_id, name')
      .eq('account_id', accountId)
      .eq('infohash', infohash)
      .maybeSingle();
    if (error) throw new Error(`Failed to read torrent location: ${error.message}`);
    const row = data as { account_id: string; infohash: string; seedbox_id: string; name: string | null } | null;
    return row
      ? { accountId: row.account_id, infohash: row.infohash, seedboxId: row.seedbox_id, name: row.name }
      : null;
  },

  async put(location) {
    const { error } = await db()
      .from(TABLE)
      .upsert(
        {
          account_id: location.accountId,
          infohash: location.infohash,
          seedbox_id: location.seedboxId,
          name: location.name,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'account_id,infohash' }
      );
    if (error) throw new Error(`Failed to save torrent location: ${error.message}`);
  },

  async remove(accountId, infohash) {
    const { error } = await db().from(TABLE).delete().eq('account_id', accountId).eq('infohash', infohash);
    if (error) throw new Error(`Failed to remove torrent location: ${error.message}`);
  },
};

/** The lower-case 40-hex infohash of a magnet, or null when it has none we can key on. */
export function infohashOf(magnet: string): string | null {
  const hash = parseMagnet(magnet)?.infohash?.toLowerCase() ?? null;
  return hash && /^[0-9a-f]{40}$/.test(hash) ? hash : null;
}

/** One of them, by `random` (0 <= n < 1). Null for an empty list. */
export function anyOf<T>(items: readonly T[], random: () => number = Math.random): T | null {
  if (items.length === 0) return null;
  return items[Math.min(items.length - 1, Math.floor(random() * items.length))] ?? null;
}

export interface Candidate {
  id: string;
}

export interface Choice<T extends Candidate> {
  box: T;
  /** The account already had this torrent on that box: nothing new was chosen. */
  already: boolean;
}

/**
 * Where a send goes.
 *
 *  1. The account already has the torrent on a box that can still take sends:
 *     that box, whatever was asked for. One copy, no duplicates.
 *  2. The owner named a box: that one, or null when it is not theirs or cannot
 *     take a send (the caller says so rather than quietly using another).
 *  3. Otherwise any box, at random.
 */
export function chooseSeedbox<T extends Candidate>(input: {
  boxes: readonly T[];
  existing: TorrentLocation | null;
  requestedId?: string | null;
  random?: () => number;
}): Choice<T> | null {
  const { boxes, existing, requestedId } = input;
  const held = existing ? boxes.find((b) => b.id === existing.seedboxId) : undefined;
  if (held) return { box: held, already: true };
  if (requestedId) {
    const asked = boxes.find((b) => b.id === requestedId);
    return asked ? { box: asked, already: false } : null;
  }
  const picked = anyOf(boxes, input.random);
  return picked ? { box: picked, already: false } : null;
}
