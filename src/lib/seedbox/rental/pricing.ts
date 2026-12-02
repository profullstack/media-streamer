/**
 * Seedbox rental pricing: a neutral per-GB rate for capacity on our own box.
 *
 * The renter pays for gigabytes downloaded onto the shared host, never for a title.
 * Nothing here knows or cares what a torrent is; it only counts bytes.
 *
 * Units: 1 GB = 1,000,000,000 bytes (decimal, the way disks and transfer are sold).
 */

/** Default rate when a host row does not set one. Anthony, 2026-12-02: about $0.35 per GB. */
export const DEFAULT_PRICE_USD_PER_GB = 0.35;

/** Prepaid packs a member can buy, in GB. */
export const GB_PACKS = [10, 50, 200] as const;
export type GbPack = (typeof GB_PACKS)[number];

export const BYTES_PER_GB = 1_000_000_000;

export function isGbPack(value: unknown): value is GbPack {
  return typeof value === 'number' && (GB_PACKS as readonly number[]).includes(value);
}

/** A usable per-GB rate: positive and finite, or the default. */
export function normalizeRate(rate: unknown): number {
  const n = typeof rate === 'string' ? Number(rate) : rate;
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : DEFAULT_PRICE_USD_PER_GB;
}

/** Price of a pack in USD, rounded to the cent. 10 GB at $0.35 is $3.50. */
export function packPriceUsd(gb: number, ratePerGb: number): number {
  if (!Number.isFinite(gb) || gb <= 0) throw new Error('Pack size must be a positive number of GB');
  return Math.round(gb * normalizeRate(ratePerGb) * 100) / 100;
}

/** Bytes as GB, exact to the byte (9 decimal places). */
export function bytesToGb(bytes: number): number {
  if (!Number.isFinite(bytes) || bytes <= 0) return 0;
  return Math.round(bytes) / BYTES_PER_GB;
}

export interface GbBalance {
  gbPurchased: number;
  gbUsed: number;
}

/** GB left on a balance (negative when a finished download overran it). */
export function remainingGb(balance: GbBalance | null | undefined): number {
  if (!balance) return 0;
  return Math.round((balance.gbPurchased - balance.gbUsed) * 1e9) / 1e9;
}

/** A renter may add torrents only while some balance is left. */
export function canAddTorrent(balance: GbBalance | null | undefined): boolean {
  return remainingGb(balance) > 0;
}

/** "12.3 GB" / "850 MB" for people. */
export function formatGb(gb: number): string {
  const sign = gb < 0 ? '-' : '';
  const abs = Math.abs(gb);
  if (abs >= 100) return `${sign}${Math.round(abs)} GB`;
  if (abs >= 1) return `${sign}${Math.round(abs * 10) / 10} GB`;
  return `${sign}${Math.round(abs * 1000)} MB`;
}

export function formatUsd(usd: number): string {
  return `$${usd.toFixed(2)}`;
}
