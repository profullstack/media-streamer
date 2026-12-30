/** The arithmetic and the form checks of paid music seeding, with nothing to connect to. */
import { isIPv4 } from 'node:net';

const MONTH_HOURS = 720;
/** Time between two checks is never paid past this: if our timer was down, nobody saw it seeding. */
export const MAX_PAID_HOURS = 12;

export interface SeedSettings {
  open: boolean;
  /** A month of holding one copy of everything, fee included. */
  catalogueUsd: number;
  /** The house's part, in basis points. */
  feeBps: number;
  monthlyCapUsd: number;
  minPayoutUsd: number;
  maxSeeders: number;
  payoutsOn: boolean;
  /** A year of everything earns a free catalogue pass (yearProgress). */
  passOffer: boolean;
  ownIps: string[];
}

/** Money can be earned now, and what is earned can be paid out. Nothing may say "paid" before both. */
export const paying = (settings: SeedSettings): boolean =>
  settings.open && settings.payoutsOn && settings.monthlyCapUsd > 0 && settings.catalogueUsd > 0;

/**
 * The month's budget is one pool for everybody. While few seed, each gets the
 * full price; once their shares together would cost more than the pool, the
 * price falls so that the pool covers them all.
 */
export const poolPrice = (settings: Pick<SeedSettings, 'catalogueUsd' | 'monthlyCapUsd'>, shares: number): number =>
  shares > 0 ? Math.min(settings.catalogueUsd, settings.monthlyCapUsd / shares) : settings.catalogueUsd;

export const PASS_MONTHS = 12;
export const PASS_RATIO = 0.9;

export interface YearProgress {
  from: string | null;
  until: string | null;
  ratio: number;
  earned: boolean;
}

/** How far a seeder of everything is towards the free catalogue pass. */
export function yearProgress(input: { since: string | null; passed: number; sampled: number }, now = new Date()): YearProgress {
  const ratio = input.sampled ? input.passed / input.sampled : 0;
  if (!input.since) return { from: null, until: null, ratio, earned: false };
  const until = new Date(input.since);
  until.setUTCMonth(until.getUTCMonth() + PASS_MONTHS);
  return { from: input.since, until: until.toISOString(), ratio, earned: now >= until && ratio >= PASS_RATIO };
}

/** What a seeder keeps of a month, holding this share (0 to 1) of the catalogue. */
export const monthlyKeptUsd = (share: number, settings: Pick<SeedSettings, 'catalogueUsd' | 'feeBps'>): number =>
  (settings.catalogueUsd * share * (10_000 - settings.feeBps)) / 10_000;

/**
 * What one check earned, before the fee (music_seed_credit takes that). The sample stands for everything the seeder chose, and
 * both ends of the stretch must have held it: the worse of the two is paid.
 */
export function earnedUsd(input: { share: number; catalogueUsd: number; hours: number; before: number; now: number }): number {
  const hours = Math.max(0, Math.min(MAX_PAID_HOURS, input.hours));
  const held = Math.max(0, Math.min(1, input.before, input.now));
  return Math.floor(input.catalogueUsd * Math.max(0, Math.min(1, input.share)) * (hours / MONTH_HOURS) * held * 1e6) / 1e6;
}

/** Hours to the next check: not predictable, and rare for a client that has been gone for days. */
export function nextCheckHours(fails: number, random: () => number = Math.random): number {
  return (fails >= 8 ? 20 : 4) + random() * 4;
}

/** An address on the public internet. We dial it, so nothing private, local or reserved. */
export function isPublicIPv4(ip: string): boolean {
  if (!isIPv4(ip)) return false;
  const [a = 0, b = 0, c = 0] = ip.split('.').map(Number);
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99))) return false;
  if (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  return true;
}

/** Who is calling, as our own nginx saw it: the LAST hop. Earlier ones are the caller's to invent. */
export function callerIp(headers: Headers): string | null {
  const last = headers.get('x-forwarded-for')?.split(',').pop()?.trim() ?? '';
  const ip = last.replace(/^::ffff:/i, '');
  return isIPv4(ip) ? ip : null;
}

export const NETWORKS = {
  USDC_POL: 'USDC on Polygon',
  USDC_SOL: 'USDC on Solana',
} as const;
export type Network = keyof typeof NETWORKS;

export interface JoinInput {
  email: string;
  payoutAddress: string;
  network: Network;
  port: number;
  /** null: everything. */
  infohashes: string[] | null;
}

/** The form, checked. A string is what to tell the person. */
export function readJoin(body: unknown): JoinInput | string {
  const input = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');
  const email = text(input.email);
  if (email.length > 200 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return 'Give an email address, for the payment notice';
  const network = text(input.network);
  if (network !== 'USDC_POL' && network !== 'USDC_SOL') return 'Choose where to be paid';
  const payoutAddress = text(input.payoutAddress);
  const valid = network === 'USDC_POL' ? /^0x[0-9a-fA-F]{40}$/ : /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
  if (!valid.test(payoutAddress)) return `That is not an address for ${NETWORKS[network]}`;
  const port = Number(input.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return 'The port is a number from 1 to 65535';
  let infohashes: string[] | null = null;
  if (input.infohashes !== 'all') {
    if (!Array.isArray(input.infohashes)) return 'Choose what to seed';
    infohashes = [...new Set(input.infohashes.filter((item): item is string => typeof item === 'string' && /^[0-9a-f]{40}$/.test(item)))];
    if (!infohashes.length) return 'Choose what to seed';
  }
  return { email, payoutAddress, network, port, infohashes };
}
