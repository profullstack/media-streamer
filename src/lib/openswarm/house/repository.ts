/**
 * Where the house seeder keeps what the hub does not: which of our hosts holds
 * the torrent for each lease it took (table openswarm_house_leases).
 *
 * The hub's own tables say a lease exists and what it has earned. They do not
 * know about hosts, and should not: any seeder could hold a lease. This is the
 * house's side of the ledger, lease -> host -> infohash, and it is also what
 * the seedbox rental asks before it deletes a torrent a renter no longer wants
 * (a lease may still need that copy).
 *
 * The table is newer than the generated types, so the client is cast the way
 * src/lib/seedbox/locations.ts does it.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { createServerClient } from '@/lib/supabase';

const TABLE = 'openswarm_house_leases';

export interface HouseLease {
  leaseId: string;
  offerId: string;
  hostId: string;
  infohash: string;
  seedTimeSeconds: number;
  /** Bytes found on the host for this torrent, once it could be measured. */
  measuredBytes: number | null;
  /** The last proof period a verdict was reported for. */
  lastPeriod: number | null;
  status: 'held' | 'released';
  releaseReason: string | null;
  createdAt: string;
  /** What the host last reported for this torrent, and when it was read. Null until a pass reads it. */
  seen: HostReading | null;
}

/** One reading of a lease's torrent on its host, taken by a house pass. */
export interface HostReading {
  /** The daemon's word for it (seeding, downloading, paused, ...), or `missing` when the host no longer lists it. */
  status: string;
  peers: number;
  /** 0 to 100. */
  progress: number;
  /** Bytes uploaded as the daemon counts them (since it last started), or null when it does not say. */
  uploadedBytes: number | null;
  at: string;
}

export interface HouseRepo {
  /** Every lease the house still has a torrent placed for. */
  listHeld(): Promise<HouseLease[]>;
  get(leaseId: string): Promise<HouseLease | null>;
  /** The host the newest row went to, held or released: where the round robin stands. Null before the first. */
  lastPlacedHostId(): Promise<string | null>;
  /** Held rows for an infohash, on any host, oldest first. */
  listHeldByInfohash(infohash: string): Promise<HouseLease[]>;
  place(row: { leaseId: string; offerId: string; hostId: string; infohash: string; seedTimeSeconds: number }): Promise<HouseLease>;
  update(leaseId: string, patch: { measuredBytes?: number; lastPeriod?: number; seedTimeSeconds?: number }): Promise<void>;
  /** Keep what a pass just read from the host. Never changes what a verdict is based on. */
  recordSeen(leaseId: string, reading: HostReading): Promise<void>;
  /** Every row for an offer, held or released, oldest first: what the offer's page reads. */
  listByOffer(offerId: string): Promise<HouseLease[]>;
  release(leaseId: string, reason: string, at: Date): Promise<void>;
}

function db(): SupabaseClient {
  return createServerClient() as unknown as SupabaseClient;
}

function toLease(row: Record<string, unknown>): HouseLease {
  return {
    leaseId: String(row.lease_id),
    offerId: String(row.offer_id),
    hostId: String(row.host_id),
    infohash: String(row.infohash),
    seedTimeSeconds: Number(row.seed_time_seconds),
    measuredBytes: row.measured_bytes == null ? null : Number(row.measured_bytes),
    lastPeriod: row.last_period == null ? null : Number(row.last_period),
    status: row.status === 'released' ? 'released' : 'held',
    releaseReason: (row.release_reason as string | null) ?? null,
    createdAt: String(row.created_at),
    seen:
      row.seen_at == null
        ? null
        : {
            status: String(row.seen_status ?? 'unknown'),
            peers: Number(row.seen_peers ?? 0),
            progress: Number(row.seen_progress ?? 0),
            uploadedBytes: row.seen_uploaded == null ? null : Number(row.seen_uploaded),
            at: String(row.seen_at),
          },
  };
}

function must<T>(result: { data: T; error: { message: string } | null }): T {
  if (result.error) throw new Error(result.error.message);
  return result.data;
}

export const supabaseHouseRepo: HouseRepo = {
  async listHeld() {
    const rows = must(await db().from(TABLE).select('*').eq('status', 'held').order('created_at', { ascending: true }));
    return ((rows ?? []) as Record<string, unknown>[]).map(toLease);
  },

  async get(leaseId) {
    const row = must(await db().from(TABLE).select('*').eq('lease_id', leaseId).maybeSingle());
    return row ? toLease(row as Record<string, unknown>) : null;
  },

  async lastPlacedHostId() {
    const rows = must(await db().from(TABLE).select('host_id, created_at').order('created_at', { ascending: false }).limit(1));
    const newest = ((rows ?? []) as Record<string, unknown>[])[0];
    return newest ? String(newest.host_id) : null;
  },

  async listHeldByInfohash(infohash) {
    const rows = must(
      await db().from(TABLE).select('*').eq('infohash', infohash).eq('status', 'held').order('created_at', { ascending: true })
    );
    return ((rows ?? []) as Record<string, unknown>[]).map(toLease);
  },

  async place(input) {
    const row = must(
      await db()
        .from(TABLE)
        .insert({
          lease_id: input.leaseId,
          offer_id: input.offerId,
          host_id: input.hostId,
          infohash: input.infohash,
          seed_time_seconds: input.seedTimeSeconds,
        })
        .select('*')
        .single()
    );
    return toLease(row as Record<string, unknown>);
  },

  async update(leaseId, patch) {
    const update: Record<string, unknown> = { updated_at: new Date().toISOString() };
    if (patch.measuredBytes !== undefined) update.measured_bytes = Math.max(0, Math.round(patch.measuredBytes));
    if (patch.lastPeriod !== undefined) update.last_period = patch.lastPeriod;
    if (patch.seedTimeSeconds !== undefined) update.seed_time_seconds = Math.max(1, Math.ceil(patch.seedTimeSeconds));
    must(await db().from(TABLE).update(update).eq('lease_id', leaseId));
  },

  async recordSeen(leaseId, reading) {
    must(
      await db()
        .from(TABLE)
        .update({
          seen_status: reading.status.slice(0, 40),
          seen_peers: Math.max(0, Math.round(reading.peers)),
          seen_progress: Math.max(0, Math.min(100, reading.progress)),
          seen_uploaded: reading.uploadedBytes == null ? null : Math.max(0, Math.round(reading.uploadedBytes)),
          seen_at: reading.at,
        })
        .eq('lease_id', leaseId)
    );
  },

  async listByOffer(offerId) {
    const rows = must(await db().from(TABLE).select('*').eq('offer_id', offerId).order('created_at', { ascending: true }));
    return ((rows ?? []) as Record<string, unknown>[]).map(toLease);
  },

  async release(leaseId, reason, at) {
    must(
      await db()
        .from(TABLE)
        .update({ status: 'released', release_reason: reason, released_at: at.toISOString(), updated_at: at.toISOString() })
        .eq('lease_id', leaseId)
        .eq('status', 'held')
    );
  },
};

/**
 * Does a live house lease keep this torrent on this host? The seedbox rental
 * asks before it deletes or pauses a torrent on a renter's account: the copy is
 * shared, and a lease somebody paid for may be the other holder.
 */
export async function houseHolds(hostId: string, infohash: string, repo: HouseRepo = supabaseHouseRepo): Promise<boolean> {
  return (await repo.listHeldByInfohash(infohash)).some((row) => row.hostId === hostId);
}
