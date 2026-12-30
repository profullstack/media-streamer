/**
 * What our own seedboxes will take off the market, and at what price a request
 * from the site is posted.
 *
 * The hub lists what its rules allow: any signed, honoured claim on any of the
 * five bases. The house seeder is narrower on purpose. c0mpute DIP 0057 states
 * "c0mpute's own seedboxes share only content with positive evidence it is
 * legal", and the same holds for these boxes. `own` and `licensed` are a
 * stranger's word for something only they can know, so the house leaves those
 * offers on the market for other seeders. It takes a PUBLIC claim whose basis
 * anyone can check from the outside: an open licence that is named in the
 * attestation, or the public domain.
 *
 * An offer outside the policy is not failed, voided or hidden. It is simply
 * not ours to seed.
 *
 * Every value is read through an EnvReader (a bracket read at run time), not as
 * `process.env.NAME`, so nothing here is frozen into the build.
 */
import { processEnv, type EnvReader } from '@/lib/seedbox/rental/hosts';
import { fromMicros, toMicros } from '../records';
import { isPrivateKey, publicKeyOf } from '../signing';
import { BASES, type Basis, type Subject, type Visibility } from '../types';

/**
 * The house seeder's public key, derived from OPENSWARM_HOUSE_SEEDER_KEY, or
 * null when the variable is missing or is not a key. Never the private half.
 */
export function housePublicKey(env: EnvReader = processEnv): string | null {
  const privateKey = env('OPENSWARM_HOUSE_SEEDER_KEY')?.trim();
  return isPrivateKey(privateKey) ? publicKeyOf(privateKey) : null;
}

/** Do not loosen without legal review: these are the bases with evidence outside the requester's word. */
export const DEFAULT_HOUSE_BASES: readonly Basis[] = ['open-license', 'public-domain'];

/**
 * The bases the house seeds. `OPENSWARM_HOUSE_BASES` (comma separated)
 * replaces the default list; a name that is not one of BASES is dropped. A
 * variable that is set but names nothing valid means the house takes nothing,
 * which is the safe reading of a typo.
 */
export function houseBases(env: EnvReader = processEnv): Basis[] {
  const raw = env('OPENSWARM_HOUSE_BASES')?.trim();
  if (!raw) return [...DEFAULT_HOUSE_BASES];
  const named = raw.split(',').map((part) => part.trim().toLowerCase());
  return BASES.filter((basis) => named.includes(basis));
}

/** What one request may be at most, unless OPENSWARM_HOUSE_MAX_GIB says otherwise. */
export const DEFAULT_HOUSE_MAX_GIB = 500;

/**
 * The largest request the house takes, in bytes. `OPENSWARM_HOUSE_MAX_GIB`,
 * default 500 (the site shows sizes in these units and calls them GB). The
 * pool is the same disks our renters pay for, so one request must not be able
 * to fill a host: this is the ceiling for any host, and the seeder only places
 * a new torrent on a host whose row says it has that much room (hasRoom).
 */
export function houseMaxBytes(env: EnvReader = processEnv): number {
  const gib = Number(env('OPENSWARM_HOUSE_MAX_GIB'));
  return (Number.isFinite(gib) && gib > 0 ? gib : DEFAULT_HOUSE_MAX_GIB) * 1024 ** 3;
}

export type PolicyVerdict = { ok: true } | { ok: false; reason: string };

export function housePolicy(
  offer: { visibility: Visibility; basis: Basis; subject: Subject; sizeBytes: number },
  env: EnvReader = processEnv
): PolicyVerdict {
  if (offer.visibility !== 'public') return { ok: false, reason: 'private swarms are left for other seeders' };
  if (!houseBases(env).includes(offer.basis)) return { ok: false, reason: `basis "${offer.basis}" is left for other seeders` };
  // torlink speaks v1 infohashes; a v2-only subject has nothing we could add.
  if (!offer.subject.infohashV1) return { ok: false, reason: 'no v1 infohash to seed' };
  if (offer.sizeBytes > houseMaxBytes(env)) return { ok: false, reason: 'larger than the house takes' };
  return { ok: true };
}

/**
 * What the seeder of a request posted from the site earns per GiB-month, as the
 * wire's six-decimal string. `OPENSWARM_HOUSE_PRICE_USD_PER_GIB_MONTH`, default
 * 0.008000: with the hub's part on top (HUB_FEE_BPS) the member pays $0.01, so
 * 100 GB for a month is $1.00 (Anthony, 2026-12-30).
 */
export function hirePrice(env: EnvReader = processEnv): string {
  const raw = env('OPENSWARM_HOUSE_PRICE_USD_PER_GIB_MONTH')?.trim() ?? '';
  return /^\d{1,6}\.\d{6}$/.test(raw) && toMicros(raw) > 0n ? raw : '0.008000';
}

/**
 * The smallest budget a request escrows for each 30 days. `OPENSWARM_HOUSE_MIN_USD`,
 * default $0.80: $1.00 to the member, the price of one torrent for a month at
 * any size up to 100 GB (HIRE_OFFER).
 */
export function hireMinBudget(env: EnvReader = processEnv): string {
  const raw = env('OPENSWARM_HOUSE_MIN_USD')?.trim() ?? '';
  return /^\d{1,6}\.\d{6}$/.test(raw) ? raw : '0.800000';
}

/**
 * The price a request is posted at: the house rate, raised when the request is
 * so small that the rate would not reach the minimum. The minimum is per 30
 * days and never for less than 30: a shorter request pays for the month, a
 * longer one pays by the day. The raised rate is rounded DOWN, so $1.00 stays
 * $1.00 and is not pushed to $1.01 by a millionth.
 */
export function hirePriceFor(
  request: { sizeBytes: number; days: number },
  env: EnvReader = processEnv
): { priceUsdPerGibMonth: string; raised: boolean } {
  const base = toMicros(hirePrice(env));
  const GIB = 1_073_741_824n;
  const bytes = BigInt(Math.max(1, Math.floor(request.sizeBytes)));
  const days = BigInt(Math.max(1, Math.floor(request.days)));
  const minimum = (toMicros(hireMinBudget(env)) * (days > 30n ? days : 30n)) / 30n;
  const needed = (minimum * GIB * 30n) / (bytes * days);
  return needed > base ? { priceUsdPerGibMonth: fromMicros(needed), raised: true } : { priceUsdPerGibMonth: fromMicros(base), raised: false };
}
