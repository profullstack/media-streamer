/**
 * What the propagation pass (./service.ts) keeps: which torrents are wanted on
 * every box, and what it has put where. Tables: supabase/migrations/
 * 20261230020000_seedbox_copies.sql. They are newer than the generated types,
 * so the client is cast the way ../rental/repository.ts does it.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { createServerClient } from '@/lib/supabase';

export type CopyState = 'copy' | 'present' | 'gone' | 'failed';

export interface CopyRow {
  hostId: string;
  infohash: string;
  state: CopyState;
  sizeBytes: number;
  /** When a free upload was first not found on a box it had been on. */
  missingSince: string | null;
  /** When `state` was last set. */
  stateAt: string;
}

/** A reason a torrent belongs on every box. */
export interface Wanted {
  infohash: string;
  /**
   * `paid`: a lease or a renter's row says so, and that row ending is what ends
   * it. `kept`: a free upload, which has no such row, so somebody deleting it
   * from a box is the only way they can say it is not wanted there.
   */
  why: 'paid' | 'kept';
}

export interface CopyRepo {
  /** Everything that belongs on every box. Throws rather than answer with part of it. */
  listWanted(): Promise<Wanted[]>;
  /** Asked again for one torrent just before a copy of it is deleted. */
  isWanted(infohash: string): Promise<boolean>;
  /** Is it in a member's own list of what is on their boxes? One of those may be this same box. */
  isPersonal(infohash: string): Promise<boolean>;
  /** The .torrent, base64, when we were given one. */
  torrentFor(infohash: string): Promise<string | null>;
  listCopies(): Promise<CopyRow[]>;
  putCopy(row: CopyRow): Promise<void>;
  dropCopy(hostId: string, infohash: string): Promise<void>;
  /** A free upload to our pool. Uploading it again puts it back on every box. */
  keep(input: { infohash: string; accountId: string | null; name: string | null; torrentBase64: string }): Promise<void>;
}

const COPIES = 'seedbox_copies';
const KEEPS = 'seedbox_pool_keeps';
const PAGE = 1000;

function db(): SupabaseClient {
  return createServerClient() as unknown as SupabaseClient;
}

function must<T>(result: { data: T; error: { message: string } | null }): T {
  if (result.error) throw new Error(result.error.message);
  return result.data;
}

type Rows = Record<string, unknown>[];

/** Every row of a query: PostgREST cuts an answer at 1000, and a missing row here would read as "not wanted". */
async function all(page: (from: number, to: number) => PromiseLike<{ data: unknown; error: { message: string } | null }>): Promise<Rows> {
  const out: Rows = [];
  for (let from = 0; ; from += PAGE) {
    const rows = (must(await page(from, from + PAGE - 1)) ?? []) as Rows;
    out.push(...rows);
    if (rows.length < PAGE) return out;
  }
}

export const supabaseCopyRepo: CopyRepo = {
  async listWanted() {
    const [leases, rented, kept] = await Promise.all([
      all((a, b) => db().from('openswarm_house_leases').select('infohash').eq('status', 'held').order('lease_id').range(a, b)),
      all((a, b) => db().from('seedbox_rental_torrents').select('infohash').eq('status', 'complete').order('id').range(a, b)),
      all((a, b) => db().from(KEEPS).select('infohash').order('infohash').range(a, b)),
    ]);
    const why = new Map<string, Wanted['why']>();
    for (const row of kept) why.set(String(row.infohash), 'kept');
    for (const row of [...leases, ...rented]) why.set(String(row.infohash), 'paid');
    return [...why].map(([infohash, reason]) => ({ infohash, why: reason }));
  },

  async isWanted(infohash) {
    const found = await Promise.all([
      db().from('openswarm_house_leases').select('infohash').eq('infohash', infohash).eq('status', 'held').limit(1),
      db().from('seedbox_rental_torrents').select('infohash').eq('infohash', infohash).in('status', ['active', 'paused', 'complete']).limit(1),
      db().from(KEEPS).select('infohash').eq('infohash', infohash).limit(1),
    ]);
    return found.some((result) => ((must(result) ?? []) as Rows).length > 0);
  },

  async isPersonal(infohash) {
    return ((must(await db().from('account_seedbox_torrents').select('infohash').eq('infohash', infohash).limit(1)) ?? []) as Rows).length > 0;
  },

  async torrentFor(infohash) {
    const kept = must(await db().from(KEEPS).select('torrent_b64').eq('infohash', infohash).maybeSingle()) as { torrent_b64?: string } | null;
    if (kept?.torrent_b64) return kept.torrent_b64;
    const sent = (must(await db().from('openswarm_uploads').select('torrent_b64').eq('infohash', infohash).limit(1)) ?? []) as Rows;
    return sent[0] ? String(sent[0].torrent_b64) : null;
  },

  async listCopies() {
    const rows = await all((a, b) => db().from(COPIES).select('*').order('host_id').order('infohash').range(a, b));
    return rows.map((row) => ({
      hostId: String(row.host_id),
      infohash: String(row.infohash),
      state: row.state as CopyState,
      sizeBytes: Number(row.size_bytes ?? 0),
      missingSince: (row.missing_since as string | null) ?? null,
      stateAt: String(row.state_at),
    }));
  },

  async putCopy(row) {
    must(
      await db()
        .from(COPIES)
        .upsert(
          {
            host_id: row.hostId,
            infohash: row.infohash,
            state: row.state,
            size_bytes: Math.max(0, Math.round(row.sizeBytes)),
            missing_since: row.missingSince,
            state_at: row.stateAt,
          },
          { onConflict: 'host_id,infohash' }
        )
    );
  },

  async dropCopy(hostId, infohash) {
    must(await db().from(COPIES).delete().eq('host_id', hostId).eq('infohash', infohash));
  },

  async keep(input) {
    must(
      await db()
        .from(KEEPS)
        .upsert(
          { infohash: input.infohash, account_id: input.accountId, name: input.name, torrent_b64: input.torrentBase64 },
          { onConflict: 'infohash' }
        )
    );
    must(await db().from(COPIES).delete().eq('infohash', input.infohash).eq('state', 'gone'));
  },
};

/** Bytes our own copies take on each box, by host id. */
export async function copyBytesByHost(repo: Pick<CopyRepo, 'listCopies'> = supabaseCopyRepo): Promise<Map<string, number>> {
  const used = new Map<string, number>();
  for (const row of await repo.listCopies()) {
    if (row.state === 'copy') used.set(row.hostId, (used.get(row.hostId) ?? 0) + row.sizeBytes);
  }
  return used;
}
