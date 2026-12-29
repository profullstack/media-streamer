/**
 * Seedbox GB rental data access.
 *
 * The tables are not in the generated `Database` type, so this uses an untyped
 * service-role client (the same approach as src/lib/seedbox/shares/repository.ts).
 * RLS lets members read their own rows; every write goes through the service role.
 *
 * The two money moves (crediting a paid order, charging a finished torrent) are
 * Postgres functions so each is one transaction and idempotent: a ledger row with a
 * unique ref is written first, and the balance only moves when that insert happened.
 * See supabase/migrations/20261202180000_seedbox_gb_rental.sql.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { createServerClient } from '@/lib/supabase';
import { toHost, type RentalHost } from './hosts';
import type { GbBalance } from './pricing';

export type TorrentStatus = 'active' | 'paused' | 'complete' | 'conflict' | 'removed';

export interface RentalTorrent {
  id: string;
  userId: string;
  hostId: string;
  infohash: string;
  /** The name torlink reports for this infohash (the folder or file on the host). */
  name: string | null;
  /** The magnet's own label, for display before torlink knows the name. Never a path. */
  label: string | null;
  status: TorrentStatus;
  sizeBytes: number | null;
  chargedAt: string | null;
  createdAt: string;
}

export interface GbOrder {
  id: string;
  userId: string;
  hostId: string;
  gb: number;
  amountUsd: number;
  status: 'pending' | 'paid' | 'expired';
  paymentId: string | null;
}

export type CreditOutcome = 'credited' | 'already_paid' | 'not_found';

export interface ChargeOutcome {
  /** False when this torrent was already charged (a replayed meter run). */
  charged: boolean;
  remainingGb: number;
}

export interface RentalRepo {
  listHosts(): Promise<RentalHost[]>;
  getTermsAcceptedAt(userId: string, version: string): Promise<string | null>;
  acceptTerms(userId: string, version: string): Promise<void>;
  getBalance(userId: string): Promise<GbBalance>;
  createOrder(input: {
    userId: string;
    hostId: string;
    gb: number;
    priceUsdPerGb: number;
    amountUsd: number;
    termsVersion: string;
  }): Promise<GbOrder>;
  setOrderPaymentId(orderId: string, paymentId: string): Promise<void>;
  creditOrder(paymentId: string, eventType: string): Promise<CreditOutcome>;
  expireOrder(paymentId: string): Promise<boolean>;
  /** Insert, or reactivate a removed row; an existing live row is returned as is. */
  upsertTorrent(input: { userId: string; hostId: string; infohash: string; label: string | null }): Promise<RentalTorrent>;
  getTorrent(id: string): Promise<RentalTorrent | null>;
  listTorrentsForUser(userId: string): Promise<RentalTorrent[]>;
  /** Every row on a host that is not removed. */
  listLiveTorrents(hostId: string): Promise<RentalTorrent[]>;
  /** Every row for an infohash, on any host and for any renter, that is not removed. */
  listLiveTorrentsByInfohash(infohash: string): Promise<RentalTorrent[]>;
  updateTorrent(id: string, patch: { name?: string; status?: TorrentStatus }): Promise<void>;
  chargeTorrent(id: string, sizeBytes: number): Promise<ChargeOutcome>;
}

function db(): SupabaseClient {
  return createServerClient() as unknown as SupabaseClient;
}

function toTorrent(row: Record<string, unknown>): RentalTorrent {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    hostId: String(row.host_id),
    infohash: String(row.infohash),
    name: (row.name as string | null) ?? null,
    label: (row.label as string | null) ?? null,
    status: row.status as TorrentStatus,
    sizeBytes: row.size_bytes == null ? null : Number(row.size_bytes),
    chargedAt: (row.charged_at as string | null) ?? null,
    createdAt: String(row.created_at),
  };
}

function toOrder(row: Record<string, unknown>): GbOrder {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    hostId: String(row.host_id),
    gb: Number(row.gb),
    amountUsd: Number(row.amount_usd),
    status: row.status as GbOrder['status'],
    paymentId: (row.coinpayportal_payment_id as string | null) ?? null,
  };
}

function must<T>(result: { data: T; error: { message: string } | null }): T {
  if (result.error) throw new Error(result.error.message);
  return result.data;
}

export const supabaseRentalRepo: RentalRepo = {
  async listHosts() {
    const rows = must(await db().from('seedbox_rental_hosts').select('*').order('created_at'));
    return ((rows ?? []) as Record<string, unknown>[]).map(toHost);
  },

  async getTermsAcceptedAt(userId, version) {
    const row = must(
      await db()
        .from('seedbox_rental_terms_acceptances')
        .select('accepted_at')
        .eq('user_id', userId)
        .eq('terms_version', version)
        .maybeSingle()
    ) as { accepted_at?: string } | null;
    return row?.accepted_at ?? null;
  },

  async acceptTerms(userId, version) {
    must(
      await db()
        .from('seedbox_rental_terms_acceptances')
        .upsert({ user_id: userId, terms_version: version }, { onConflict: 'user_id,terms_version', ignoreDuplicates: true })
    );
  },

  async getBalance(userId) {
    const row = must(
      await db().from('seedbox_gb_balances').select('gb_purchased, gb_used').eq('user_id', userId).maybeSingle()
    ) as { gb_purchased?: unknown; gb_used?: unknown } | null;
    return { gbPurchased: Number(row?.gb_purchased ?? 0), gbUsed: Number(row?.gb_used ?? 0) };
  },

  async createOrder(input) {
    const row = must(
      await db()
        .from('seedbox_gb_orders')
        .insert({
          user_id: input.userId,
          host_id: input.hostId,
          gb: input.gb,
          price_usd_per_gb: input.priceUsdPerGb,
          amount_usd: input.amountUsd,
          terms_version: input.termsVersion,
        })
        .select('*')
        .single()
    );
    return toOrder(row as Record<string, unknown>);
  },

  async setOrderPaymentId(orderId, paymentId) {
    must(await db().from('seedbox_gb_orders').update({ coinpayportal_payment_id: paymentId }).eq('id', orderId));
  },

  async creditOrder(paymentId, eventType) {
    const out = must(await db().rpc('seedbox_gb_credit_order', { p_payment_id: paymentId, p_event: eventType }));
    return String(out) as CreditOutcome;
  },

  async expireOrder(paymentId) {
    const rows = must(
      await db()
        .from('seedbox_gb_orders')
        .update({ status: 'expired' })
        .eq('coinpayportal_payment_id', paymentId)
        .eq('status', 'pending')
        .select('id')
    );
    return Array.isArray(rows) && rows.length > 0;
  },

  async upsertTorrent(input) {
    const existing = must(
      await db()
        .from('seedbox_rental_torrents')
        .select('*')
        .eq('user_id', input.userId)
        .eq('host_id', input.hostId)
        .eq('infohash', input.infohash)
        .maybeSingle()
    ) as Record<string, unknown> | null;
    if (existing) {
      const t = toTorrent(existing);
      if (t.status !== 'removed') return t;
      const row = must(
        await db()
          .from('seedbox_rental_torrents')
          .update({ status: t.chargedAt ? 'complete' : 'active', name: null })
          .eq('id', t.id)
          .select('*')
          .single()
      );
      return toTorrent(row as Record<string, unknown>);
    }
    const row = must(
      await db()
        .from('seedbox_rental_torrents')
        .insert({ user_id: input.userId, host_id: input.hostId, infohash: input.infohash, label: input.label })
        .select('*')
        .single()
    );
    return toTorrent(row as Record<string, unknown>);
  },

  async getTorrent(id) {
    const row = must(await db().from('seedbox_rental_torrents').select('*').eq('id', id).maybeSingle());
    return row ? toTorrent(row as Record<string, unknown>) : null;
  },

  async listTorrentsForUser(userId) {
    const rows = must(
      await db()
        .from('seedbox_rental_torrents')
        .select('*')
        .eq('user_id', userId)
        .neq('status', 'removed')
        .order('created_at', { ascending: false })
    );
    return ((rows ?? []) as Record<string, unknown>[]).map(toTorrent);
  },

  async listLiveTorrentsByInfohash(infohash) {
    const rows = must(
      await db()
        .from('seedbox_rental_torrents')
        .select('*')
        .eq('infohash', infohash)
        .neq('status', 'removed')
        .order('created_at')
    );
    return ((rows ?? []) as Record<string, unknown>[]).map(toTorrent);
  },

  async listLiveTorrents(hostId) {
    const rows = must(
      await db()
        .from('seedbox_rental_torrents')
        .select('*')
        .eq('host_id', hostId)
        .neq('status', 'removed')
        .order('created_at', { ascending: true })
    );
    return ((rows ?? []) as Record<string, unknown>[]).map(toTorrent);
  },

  async updateTorrent(id, patch) {
    const update: Record<string, unknown> = {};
    if (patch.name !== undefined) update.name = patch.name;
    if (patch.status !== undefined) update.status = patch.status;
    if (Object.keys(update).length === 0) return;
    must(await db().from('seedbox_rental_torrents').update(update).eq('id', id));
  },

  async chargeTorrent(id, sizeBytes) {
    const out = must(
      await db().rpc('seedbox_gb_charge_torrent', { p_torrent_id: id, p_size_bytes: Math.max(0, Math.round(sizeBytes)) })
    ) as { charged?: boolean; remaining_gb?: unknown } | null;
    return { charged: out?.charged === true, remainingGb: Number(out?.remaining_gb ?? 0) };
  },
};
