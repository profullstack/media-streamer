/**
 * What an upload needs kept between requests (table openswarm_uploads): the
 * .torrent a request was posted with, and which of our hosts its files are
 * being sent to.
 *
 * The .torrent is kept because a host cannot do anything with files alone. It
 * needs the piece hashes to check them, and for a torrent made in a browser a
 * minute ago there is no swarm to ask. The host is kept because bytes sent to
 * one box are no use on another: every chunk of one upload, and the lease that
 * is later placed for it (house/seeder.ts chooseHost), must land on the same one.
 *
 * The table is newer than the generated types, so the client is cast the way
 * ../house/repository.ts does it.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { createServerClient } from '@/lib/supabase';

const TABLE = 'openswarm_uploads';

export interface UploadRow {
  offerId: string;
  infohash: string;
  accountId: string;
  /** The .torrent, base64. */
  torrentBase64: string;
  /** The host the files go to, once one was chosen. */
  hostId: string | null;
  /** When the host was told to add the torrent over the uploaded files. */
  finishedAt: string | null;
  createdAt: string;
}

export interface UploadRepo {
  get(offerId: string): Promise<UploadRow | null>;
  /** Keep the .torrent for an offer. A row that already exists keeps its host. */
  save(row: { offerId: string; infohash: string; accountId: string; torrentBase64: string }): Promise<void>;
  setHost(offerId: string, hostId: string): Promise<void>;
  markFinished(offerId: string, at: Date): Promise<void>;
  /** The host files for this infohash were last sent to, for any offer. Null when none were. */
  hostForInfohash(infohash: string): Promise<string | null>;
}

function db(): SupabaseClient {
  return createServerClient() as unknown as SupabaseClient;
}

function must<T>(result: { data: T; error: { message: string } | null }): T {
  if (result.error) throw new Error(result.error.message);
  return result.data;
}

function toRow(row: Record<string, unknown>): UploadRow {
  return {
    offerId: String(row.offer_id),
    infohash: String(row.infohash),
    accountId: String(row.account_id),
    torrentBase64: String(row.torrent_b64),
    hostId: row.host_id == null ? null : String(row.host_id),
    finishedAt: row.finished_at == null ? null : String(row.finished_at),
    createdAt: String(row.created_at),
  };
}

export const supabaseUploadRepo: UploadRepo = {
  async get(offerId) {
    const row = must(await db().from(TABLE).select('*').eq('offer_id', offerId).maybeSingle());
    return row ? toRow(row as Record<string, unknown>) : null;
  },

  async save(input) {
    must(
      await db()
        .from(TABLE)
        .upsert(
          {
            offer_id: input.offerId,
            infohash: input.infohash,
            account_id: input.accountId,
            torrent_b64: input.torrentBase64,
            updated_at: new Date().toISOString(),
          },
          { onConflict: 'offer_id' }
        )
    );
  },

  async setHost(offerId, hostId) {
    must(await db().from(TABLE).update({ host_id: hostId, updated_at: new Date().toISOString() }).eq('offer_id', offerId));
  },

  async markFinished(offerId, at) {
    must(await db().from(TABLE).update({ finished_at: at.toISOString(), updated_at: at.toISOString() }).eq('offer_id', offerId));
  },

  async hostForInfohash(infohash) {
    // A handful of rows at most (one per request for the same torrent), so the
    // ones without a host yet are skipped here instead of in the query.
    const rows = must(
      await db().from(TABLE).select('host_id, updated_at').eq('infohash', infohash).order('updated_at', { ascending: false }).limit(20)
    );
    const placed = ((rows ?? []) as Record<string, unknown>[]).find((row) => row.host_id != null);
    return placed ? String(placed.host_id) : null;
  },
};

/** The same contract in memory, for tests. */
export function memoryUploadRepo(): UploadRepo & { rows: Map<string, UploadRow> } {
  const rows = new Map<string, UploadRow>();
  let tick = 0;
  const touched = new Map<string, number>();
  return {
    rows,
    async get(offerId) {
      return rows.get(offerId) ?? null;
    },
    async save(input) {
      const existing = rows.get(input.offerId);
      rows.set(input.offerId, {
        offerId: input.offerId,
        infohash: input.infohash,
        accountId: input.accountId,
        torrentBase64: input.torrentBase64,
        hostId: existing?.hostId ?? null,
        finishedAt: existing?.finishedAt ?? null,
        createdAt: existing?.createdAt ?? new Date(0).toISOString(),
      });
      touched.set(input.offerId, (tick += 1));
    },
    async setHost(offerId, hostId) {
      const row = rows.get(offerId);
      if (row) rows.set(offerId, { ...row, hostId });
      touched.set(offerId, (tick += 1));
    },
    async markFinished(offerId, at) {
      const row = rows.get(offerId);
      if (row) rows.set(offerId, { ...row, finishedAt: at.toISOString() });
      touched.set(offerId, (tick += 1));
    },
    async hostForInfohash(infohash) {
      const placed = [...rows.values()]
        .filter((row) => row.infohash === infohash && row.hostId)
        .sort((a, b) => (touched.get(b.offerId) ?? 0) - (touched.get(a.offerId) ?? 0));
      return placed[0]?.hostId ?? null;
    },
  };
}
