/**
 * In-memory RentalRepo with the same contract as the Supabase one, including the
 * idempotency the SQL functions give (one ledger row per order and per torrent).
 * Used by tests; holds no secrets and touches no network.
 */

import type { RentalHost } from './hosts';
import { bytesToGb, remainingGb, type GbBalance } from './pricing';
import type { ChargeOutcome, CreditOutcome, GbOrder, RentalRepo, RentalTorrent } from './repository';

export interface LedgerRow {
  userId: string;
  kind: 'purchase' | 'usage';
  deltaGb: number;
  ref: string;
}

export class MemoryRentalRepo implements RentalRepo {
  hosts: RentalHost[] = [];
  terms = new Map<string, string>();
  balances = new Map<string, GbBalance>();
  orders = new Map<string, GbOrder & { termsVersion: string }>();
  torrents = new Map<string, RentalTorrent>();
  ledger: LedgerRow[] = [];
  private seq = 0;
  private clock = 0;

  private nextId(prefix: string): string {
    this.seq += 1;
    return `${prefix}-${this.seq}`;
  }

  private tick(): string {
    this.clock += 1;
    return new Date(Date.UTC(2026, 11, 2, 0, 0, this.clock)).toISOString();
  }

  private addLedger(row: LedgerRow): boolean {
    if (this.ledger.some((l) => l.ref === row.ref)) return false;
    this.ledger.push(row);
    return true;
  }

  async listHosts() {
    return [...this.hosts];
  }
  async getTermsAcceptedAt(userId: string, version: string) {
    return this.terms.get(`${userId}:${version}`) ?? null;
  }
  async acceptTerms(userId: string, version: string) {
    const key = `${userId}:${version}`;
    if (!this.terms.has(key)) this.terms.set(key, this.tick());
  }
  async getBalance(userId: string) {
    return { ...(this.balances.get(userId) ?? { gbPurchased: 0, gbUsed: 0 }) };
  }
  async createOrder(input: Parameters<RentalRepo['createOrder']>[0]) {
    const order = {
      id: this.nextId('order'),
      userId: input.userId,
      hostId: input.hostId,
      gb: input.gb,
      amountUsd: input.amountUsd,
      status: 'pending' as const,
      paymentId: null,
      termsVersion: input.termsVersion,
    };
    this.orders.set(order.id, order);
    return { ...order };
  }
  async setOrderPaymentId(orderId: string, paymentId: string) {
    const o = this.orders.get(orderId);
    if (o) o.paymentId = paymentId;
  }
  async creditOrder(paymentId: string): Promise<CreditOutcome> {
    const order = [...this.orders.values()].find((o) => o.paymentId === paymentId);
    if (!order) return 'not_found';
    if (order.status === 'paid') return 'already_paid';
    order.status = 'paid';
    if (this.addLedger({ userId: order.userId, kind: 'purchase', deltaGb: order.gb, ref: `order:${order.id}` })) {
      const b = this.balances.get(order.userId) ?? { gbPurchased: 0, gbUsed: 0 };
      this.balances.set(order.userId, { ...b, gbPurchased: b.gbPurchased + order.gb });
    }
    return 'credited';
  }
  async expireOrder(paymentId: string) {
    const order = [...this.orders.values()].find((o) => o.paymentId === paymentId);
    if (!order || order.status !== 'pending') return false;
    order.status = 'expired';
    return true;
  }
  async upsertTorrent(input: { userId: string; hostId: string; infohash: string; label: string | null }) {
    const existing = [...this.torrents.values()].find(
      (t) => t.userId === input.userId && t.hostId === input.hostId && t.infohash === input.infohash
    );
    if (existing) {
      if (existing.status === 'removed') {
        existing.status = existing.chargedAt ? 'complete' : 'active';
        existing.name = null;
      }
      return { ...existing };
    }
    const row: RentalTorrent = {
      id: this.nextId('torrent'),
      userId: input.userId,
      hostId: input.hostId,
      infohash: input.infohash,
      name: null,
      label: input.label,
      status: 'active',
      sizeBytes: null,
      chargedAt: null,
      createdAt: this.tick(),
    };
    this.torrents.set(row.id, row);
    return { ...row };
  }
  async getTorrent(id: string) {
    const t = this.torrents.get(id);
    return t ? { ...t } : null;
  }
  async listTorrentsForUser(userId: string) {
    return [...this.torrents.values()].filter((t) => t.userId === userId && t.status !== 'removed').map((t) => ({ ...t }));
  }
  async listLiveTorrentsByInfohash(infohash: string) {
    return [...this.torrents.values()]
      .filter((t) => t.infohash === infohash && t.status !== 'removed')
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((t) => ({ ...t }));
  }
  async listLiveTorrents(hostId: string) {
    return [...this.torrents.values()]
      .filter((t) => t.hostId === hostId && t.status !== 'removed')
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((t) => ({ ...t }));
  }
  async updateTorrent(id: string, patch: { name?: string; status?: RentalTorrent['status'] }) {
    const t = this.torrents.get(id);
    if (!t) return;
    if (patch.name !== undefined) t.name = patch.name;
    if (patch.status !== undefined) t.status = patch.status;
  }
  async chargeTorrent(id: string, sizeBytes: number): Promise<ChargeOutcome> {
    const t = this.torrents.get(id);
    if (!t) return { charged: false, remainingGb: 0 };
    const balance = () => remainingGb(this.balances.get(t.userId));
    if (t.chargedAt) return { charged: false, remainingGb: balance() };
    t.chargedAt = this.tick();
    t.sizeBytes = sizeBytes;
    const gb = bytesToGb(sizeBytes);
    if (this.addLedger({ userId: t.userId, kind: 'usage', deltaGb: -gb, ref: `torrent:${t.id}` })) {
      const b = this.balances.get(t.userId) ?? { gbPurchased: 0, gbUsed: 0 };
      this.balances.set(t.userId, { ...b, gbUsed: b.gbUsed + gb });
    }
    return { charged: true, remainingGb: balance() };
  }
}
