/**
 * Paying anybody to seed our own music.
 *
 * Anthony, 2026-12-30: "make an open offer to pay to seed it", from the whole
 * catalogue, and earlier: pay people outside c0mpute too. So there is no
 * account and nothing to install. A seeder names the port of the client they
 * already run, a wallet, and the torrents; the request itself proves the IP is
 * theirs. We then turn up a few times a day at no fixed time as an ordinary
 * peer, take a random piece from a random few of those torrents, and pay for
 * the time between two checks in proportion to what was really there.
 *
 * What is paid for is the discographies: together they are one copy of
 * everything, and the single albums are the same songs again.
 *
 * The price, the fee, the monthly cap and both switches are one database row
 * (music_seed_settings). The cap is applied by music_seed_credit in the
 * database. Payouts go through CoinPay from a wallet that is locked until its
 * owner unlocks it, so a payout can wait but cannot be made by this code alone.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';

import { createServerClient } from '@/lib/supabase';
import {
  earnedUsd,
  isPublicIPv4,
  nextCheckHours,
  poolPrice,
  yearProgress,
  type JoinInput,
  type SeedSettings,
  type YearProgress,
} from './rules';
import { provePiece, readPieces, type Proof } from './wire';

export class SeederError extends Error {
  constructor(
    message: string,
    readonly status = 400
  ) {
    super(message);
    this.name = 'SeederError';
  }
}

const SAMPLE = 6;
const db = (): SupabaseClient => createServerClient() as unknown as SupabaseClient;
const hashToken = (token: string): string => createHash('sha256').update(token).digest('hex');
type Row = Record<string, unknown>;

export async function seedSettings(): Promise<SeedSettings> {
  const { data, error } = await db().from('music_seed_settings').select('*').single();
  if (error) throw new Error(error.message);
  const row = data as Row;
  return {
    open: row.open === true,
    catalogueUsd: Number(row.catalogue_usd),
    feeBps: Number(row.fee_bps),
    monthlyCapUsd: Number(row.monthly_cap_usd),
    minPayoutUsd: Number(row.min_payout_usd),
    maxSeeders: Number(row.max_seeders),
    payoutsOn: row.payouts_on === true,
    passOffer: row.pass_offer === true,
    ownIps: (row.own_ips as string[]) ?? [],
  };
}

/** Who passed their last check, and how many whole catalogues they hold between them. */
export async function seedingNow(): Promise<{
  seeders: number;
  shares: number;
}> {
  const [{ data, error }, { data: ours, error: oursError }] = await Promise.all([
    db().from('music_seeders').select('infohashes, last_ratio').eq('status', 'seeding').limit(1000),
    db().from('own_music_torrents').select('infohash, size_bytes').eq('kind', 'discography').limit(1000),
  ]);
  if (error || oursError) throw new Error((error ?? oursError)?.message);
  const sizes = new Map(((ours ?? []) as Row[]).map((row) => [String(row.infohash), Number(row.size_bytes)]));
  const all = [...sizes.values()].reduce((sum, size) => sum + size, 0);
  const rows = (data ?? []) as Row[];
  const held = rows.reduce(
    (sum, row) => sum + (row.infohashes as string[]).reduce((bytes, hash) => bytes + (sizes.get(hash) ?? 0), 0) * Number(row.last_ratio),
    0
  );
  return { seeders: rows.length, shares: all ? held / all : 0 };
}

async function seederBy(token: string): Promise<Row> {
  if (!/^[\w-]{20,64}$/.test(token)) throw new SeederError('No such seeder', 404);
  const { data, error } = await db().from('music_seeders').select('*').eq('token_hash', hashToken(token)).maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) throw new SeederError('No such seeder', 404);
  return data as Row;
}

/** An address may join once, never from our own boxes, and one owner cannot take every place. */
async function claimIp(ip: string | null, settings: SeedSettings): Promise<string> {
  if (!ip || !isPublicIPv4(ip)) throw new SeederError('We need to reach your client at a public IPv4 address, and this request has none');
  if (settings.ownIps.includes(ip)) throw new SeederError('That is one of our own servers', 403);
  const { data, error } = await db().from('music_seeders').select('id').eq('ip', ip).neq('status', 'stopped').limit(1);
  if (error) throw new Error(error.message);
  if (data?.length) throw new SeederError('A seeder is already registered at your address. Open its status link instead.', 409);
  return ip;
}

/** Register a seeder. `ip` is null when the client runs on another machine, which then calls `here`. */
export async function joinSeeder(input: JoinInput, ip: string | null, here: boolean): Promise<{ token: string }> {
  const settings = await seedSettings();
  const { count, error: countError } = await db()
    .from('music_seeders')
    .select('id', { count: 'exact', head: true })
    .neq('status', 'stopped');
  if (countError) throw new Error(countError.message);
  if ((count ?? 0) >= settings.maxSeeders)
    throw new SeederError('Every paid place is taken right now. You are welcome to seed for free.', 409);
  const { data: same, error: sameError } = await db()
    .from('music_seeders')
    .select('id')
    .ilike('payout_address', input.payoutAddress)
    .neq('status', 'stopped');
  if (sameError) throw new Error(sameError.message);
  if ((same ?? []).length >= 2) throw new SeederError('That wallet already has two seeders, which is the limit', 409);

  const { data: ours, error: oursError } = await db().from('own_music_torrents').select('infohash').eq('kind', 'discography').limit(1000);
  if (oursError) throw new Error(oursError.message);
  const catalogue = new Set((ours ?? []).map((row) => String((row as Row).infohash)));
  const infohashes = input.infohashes ? input.infohashes.filter((hash) => catalogue.has(hash)) : [...catalogue];
  if (!infohashes.length) throw new SeederError('Choose what to seed');

  const token = randomBytes(24).toString('base64url');
  const { error } = await db()
    .from('music_seeders')
    .insert({
      token_hash: hashToken(token),
      ip: here ? await claimIp(ip, settings) : null,
      port: input.port,
      email: input.email,
      payout_address: input.payoutAddress,
      payout_network: input.network,
      infohashes,
    });
  if (error)
    throw new SeederError(
      /duplicate/i.test(error.message) ? 'A seeder is already registered at your address' : 'Could not save that just now',
      409
    );
  return { token };
}

/** Called FROM the machine that seeds: its address is the one we will check. */
export async function claimHere(token: string, ip: string | null): Promise<void> {
  const row = await seederBy(token);
  if (row.ip === ip && ip) return;
  const claimed = await claimIp(ip, await seedSettings());
  const { error } = await db()
    .from('music_seeders')
    .update({
      ip: claimed,
      last_ratio: 0,
      last_check_at: null,
      next_check_at: new Date().toISOString(),
    })
    .eq('id', String(row.id));
  if (error) throw new SeederError('Could not save that address just now', 409);
}

export interface SeederStatus {
  status: string;
  address: string | null;
  torrents: number;
  bytes: number;
  share: number;
  note: string | null;
  lastCheckAt: string | null;
  balanceUsd: number;
  earnedUsd: number;
  paidUsd: number;
  /** Towards the free catalogue pass; null when it is not offered or not everything is seeded. */
  year: YearProgress | null;
}

/** The size of what a seeder chose, and its share of one copy of everything. */
async function chosenBytes(infohashes: string[]): Promise<{ bytes: number; share: number }> {
  const { data, error } = await db().from('own_music_torrents').select('infohash, size_bytes').eq('kind', 'discography').limit(1000);
  if (error) throw new Error(error.message);
  const chosen = new Set(infohashes);
  let bytes = 0;
  let all = 0;
  for (const row of (data ?? []) as Row[]) {
    all += Number(row.size_bytes);
    if (chosen.has(String(row.infohash))) bytes += Number(row.size_bytes);
  }
  return { bytes, share: all ? bytes / all : 0 };
}

/** The year starts at the first check that passed; every check since then counts. */
async function yearOf(seederId: string): Promise<YearProgress> {
  const { data, error } = await db().rpc('music_seed_record', { p_seeder: seederId });
  if (error) throw new Error(error.message);
  const record = (data as Row[] | null)?.[0];
  return yearProgress({
    since: (record?.since as string | null) ?? null,
    passed: Number(record?.passed ?? 0),
    sampled: Number(record?.sampled ?? 0),
  });
}

export async function seederStatus(token: string): Promise<SeederStatus> {
  const row = await seederBy(token);
  const infohashes = row.infohashes as string[];
  const held = await chosenBytes(infohashes);
  return {
    status: String(row.status),
    address: row.ip ? `${row.ip}:${row.port}` : null,
    torrents: infohashes.length,
    ...held,
    note: (row.note as string | null) ?? null,
    lastCheckAt: (row.last_check_at as string | null) ?? null,
    balanceUsd: Number(row.balance_usd),
    earnedUsd: Number(row.earned_usd),
    paidUsd: Number(row.paid_usd),
    year: held.share >= 1 && (await seedSettings()).passOffer ? await yearOf(String(row.id)) : null,
  };
}

export async function leaveSeeder(token: string): Promise<void> {
  const row = await seederBy(token);
  await db().from('music_seeders').update({ status: 'stopped' }).eq('id', String(row.id));
}

interface Sampled {
  passed: number;
  sampled: number;
  detail: string;
}

/** Take a random piece from a random few of the seeder's torrents. */
async function sample(row: Row, size: number, timeoutMs: number): Promise<Sampled> {
  const pool = [...(row.infohashes as string[])];
  const picked: string[] = [];
  while (picked.length < size && pool.length) picked.push(...pool.splice(Math.floor(Math.random() * pool.length), 1));
  const { data, error } = await db().from('own_music_torrents').select('infohash, name, torrent_b64').in('infohash', picked);
  if (error) throw new Error(error.message);
  const torrents = (data ?? []) as Row[];
  const results = await Promise.all(
    torrents.map(async (torrent): Promise<{ name: string; proof: Proof }> => {
      const pieces = readPieces(Buffer.from(String(torrent.torrent_b64), 'base64'));
      const proof = pieces
        ? await provePiece({ host: String(row.ip), port: Number(row.port) }, pieces, { timeoutMs })
        : { ok: false, why: 'our copy of the torrent could not be read' };
      return { name: String(torrent.name), proof };
    })
  );
  const passed = results.filter((result) => result.proof.ok).length;
  const bad = results.find((result) => !result.proof.ok);
  return {
    passed,
    sampled: results.length,
    detail: `${passed} of ${results.length} torrents we tried sent a correct piece${bad ? `. ${bad.name}: ${bad.proof.why}` : ''}`,
  };
}

/** The "check me now" button: shows the seeder what a check would see. It earns nothing. */
export async function probeNow(token: string): Promise<Sampled> {
  const row = await seederBy(token);
  if (!row.ip) throw new SeederError('First run the command on the machine that seeds, so we know its address');
  if (row.status === 'stopped') throw new SeederError('This seeder was stopped', 409);
  const now = Date.now();
  const cutoff = new Date(now - 45_000).toISOString();
  const { data, error } = await db()
    .from('music_seeders')
    .update({ probed_at: new Date(now).toISOString() })
    .eq('id', String(row.id))
    .or(`probed_at.is.null,probed_at.lt.${cutoff}`)
    .select('id');
  if (error) throw new Error(error.message);
  if (!data?.length) throw new SeederError('Give it a minute between checks', 429);
  return sample(row, 3, 30_000);
}

export interface SeederTick {
  checked: number;
  creditedUsd: number;
  paid: number;
  errors: string[];
}

/** One pass: every due check, then every due payout. */
export async function seederTick(now = new Date()): Promise<SeederTick> {
  const summary: SeederTick = {
    checked: 0,
    creditedUsd: 0,
    paid: 0,
    errors: [],
  };
  const settings = await seedSettings();
  const { data, error } = await db()
    .from('music_seeders')
    .select('*')
    .not('ip', 'is', null)
    .neq('status', 'stopped')
    .lte('next_check_at', now.toISOString())
    .order('next_check_at')
    .limit(20);
  if (error) throw new Error(error.message);
  const price = data?.length ? poolPrice(settings, (await seedingNow()).shares) : 0;

  await Promise.all(
    ((data ?? []) as Row[]).map(async (row) => {
      try {
        // Claim the row first, so a pass that overlaps this one does not check, and pay, twice.
        const hours = nextCheckHours(Number(row.fails));
        const next = new Date(now.getTime() + hours * 3_600_000).toISOString();
        const { data: mine } = await db()
          .from('music_seeders')
          .update({ next_check_at: next })
          .eq('id', String(row.id))
          .eq('next_check_at', String(row.next_check_at))
          .select('id');
        if (!mine?.length) return;

        const result = settings.ownIps.includes(String(row.ip))
          ? { passed: 0, sampled: 1, detail: 'this is one of our own servers' }
          : await sample(row, SAMPLE, 40_000);
        const since = row.last_check_at ? (now.getTime() - Date.parse(String(row.last_check_at))) / 3_600_000 : 0;
        const amount = earnedUsd({
          share: (await chosenBytes(row.infohashes as string[])).share,
          catalogueUsd: price,
          hours: since,
          before: Number(row.last_ratio),
          now: result.sampled ? result.passed / result.sampled : 0,
        });
        const { data: granted, error: failed } = await db().rpc('music_seed_credit', {
          p_seeder: row.id,
          p_amount: amount,
          p_passed: result.passed,
          p_sampled: result.sampled,
          p_detail: result.detail,
          p_next: next,
        });
        if (failed) throw new Error(failed.message);
        summary.checked += 1;
        summary.creditedUsd += Number(granted ?? 0);
      } catch (problem) {
        summary.errors.push(problem instanceof Error ? problem.message : String(problem));
      }
    })
  );

  const { data: owed } = await db().from('music_seeders').select('id, email').gte('balance_usd', settings.minPayoutUsd).limit(20);
  for (const row of (owed ?? []) as Row[]) {
    const { data: begun, error: refused } = await db().rpc('music_payout_begin', { p_seeder: row.id });
    if (refused) summary.errors.push(refused.message);
    const payout = (begun as Row[] | null)?.[0];
    if (!payout) continue;
    const outcome = await sendPayout(payout, String(row.email));
    const { error: unsaved } = await db().rpc('music_payout_end', {
      p_id: payout.id,
      p_status: outcome.status,
      p_coinpay: outcome.id ?? null,
      p_tx: outcome.tx ?? null,
      p_error: outcome.error ?? null,
    });
    if (unsaved) summary.errors.push(`payout ${String(payout.id)}: ${unsaved.message}`);
    if (outcome.status === 'sent') summary.paid += 1;
    else {
      summary.errors.push(`payout ${String(payout.id)}: ${outcome.error ?? outcome.status}`);
      break; // a locked or empty wallet refuses the next one too
    }
  }
  return summary;
}

type Outcome = {
  status: 'sent' | 'failed' | 'unknown';
  id?: string;
  tx?: string;
  error?: string;
};

/**
 * Send one payout through CoinPay. Only an answer that says no money moved is
 * `failed`; silence, a broken connection or a record that did not complete is
 * `unknown` and waits for a person, because trying again could pay twice.
 */
export async function sendPayout(payout: Row, email: string, fetchImpl: typeof fetch = fetch): Promise<Outcome> {
  const key = process.env['COINPAYPORTAL_API_KEY'];
  if (!key) return { status: 'failed', error: 'CoinPay is not set up' };
  try {
    const response = await fetchImpl('https://coinpayportal.com/api/payouts/create', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${key}`,
        'user-agent': 'bittorrented.com',
      },
      body: JSON.stringify({
        recipient_email: email,
        recipient_wallet: payout.address,
        amount_usd: Number(payout.amount_usd),
        cryptocurrency: payout.network,
        metadata: { type: 'music_seeding', payout: payout.id },
      }),
      signal: AbortSignal.timeout(90_000),
    });
    const body = (await response.json().catch(() => null)) as {
      success?: boolean;
      error?: string;
      payout?: { id?: string; tx_hash?: string; status?: string };
    } | null;
    const made = body?.payout;
    if (response.ok && body?.success && made?.tx_hash) return { status: 'sent', id: made.id, tx: made.tx_hash };
    const error = body?.error ?? `CoinPay answered ${response.status}`;
    // No payout record: it was refused before anything could be sent.
    if (response.status >= 400 && response.status < 500 && body && !made) return { status: 'failed', error };
    return { status: 'unknown', id: made?.id, tx: made?.tx_hash, error };
  } catch (problem) {
    return {
      status: 'unknown',
      error: problem instanceof Error ? problem.message : String(problem),
    };
  }
}
