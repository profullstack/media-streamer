/**
 * The house seeder: our own seedbox pool takes the work on the swarm market.
 *
 * Until this existed the market had requesters in theory and nobody to seed for
 * them. `tick()` is the whole of the house's behaviour, run on a schedule:
 *
 *   1. honour claims whose window has passed, and settle offers whose term ran out;
 *   2. take a lease on every funded, listed offer that passes the house policy
 *      (./policy.ts), signing the request with the house key as any seeder would;
 *   3. place each lease on ONE host and send torlink the magnet with a seed time
 *      that covers the lease;
 *   4. once per proof period, ask that host whether it holds and seeds the
 *      torrent, and report the verdict to the hub;
 *   5. when a lease is over, delete the torrent unless somebody else needs it.
 *
 * The pool rules are the seedbox rental's (2026-12-29): one physical copy per
 * torrent and no redundancy, a host must answer /health to be used, a host that
 * already holds the infohash (for a lease or for a renter) is used instead of
 * downloading it again, and otherwise the live hosts take turns: each new
 * torrent goes to the host after the one that got the last (Anthony,
 * 2026-12-29: "make it automatic round robin so it rotates through"). Nobody
 * accepts a request by hand; a host that is down just misses its turn.
 *
 * Who is checking whom. The verdict in step 4 comes from the host's own
 * torlink, and both the hub and the seeder are ours, so this is the hub
 * checking its own box. It is an honest probe of what the box reports, not an
 * independent proof: nothing here connects to the swarm as a stranger and asks
 * for a piece. A peer-wire verifier is the piece that would make a proof mean
 * the same for an outside seeder, and it is not built.
 *
 * Everything outside this file is injected (the hub's functions, the pool, the
 * torlink client, the clock, the env), so the tests drive a
 * whole lease through fakes and never touch a daemon, a port or the database.
 */
import type { EnvReader, RentalHost } from '@/lib/seedbox/rental/hosts';
import type { RentalTorrent } from '@/lib/seedbox/rental/repository';
import { torlinkMagnet, type SizedTree, type TorlinkAction, type TorlinkTorrent } from '@/lib/seedbox/rental/torlink';
import type { PartyKind } from '../lanes';
import type { leaseRequestRecord } from '../service';
import { isPrivateKey, publicKeyOf, signRecord } from '../signing';
import type { Attestation, Basis, Lease, MarketRow, Offer, Party, Visibility } from '../types';
import { housePolicy } from './policy';
import type { HouseLease, HouseRepo } from './repository';

export const HOUSE_LABEL = 'BitTorrented seedboxes';

/**
 * Where the house is paid. `takeLease` refuses a seeder with nowhere to pay,
 * and the house is paid by the same hub that owes it, so its earnings stay on
 * the hub's books under an internal payee instead of a chain address. Paying
 * seeders out is not built; when it is, this is the row to give a real address.
 */
export const HOUSE_PAYOUT = { address: 'bittorrented-house', network: 'internal' } as const;

/**
 * How long a new lease may still be downloading before that counts against it.
 * The hub writes `graceHours: 24` into every lease record (takeLease), so the
 * house uses the hub's number instead of holding a second opinion about it.
 */
export const FETCH_GRACE_HOURS = 24;

/**
 * Seed past the end of the lease by this much. torlink counts a seed limit from
 * when the download finished, which we only know to within a tick, and the
 * last proof period must not find the torrent already stopped.
 */
export const SEED_MARGIN_HOURS = 24;

/** More than this far over the declared size fails the period: the requester paid for less than we hold. */
const OVERSIZE_PERCENT = 5;

const LIVE: readonly Lease['status'][] = ['fetching', 'proven', 'lapsed'];

/** The hub functions the house uses. All of them are exports of ../service.ts. */
export interface HouseHub {
  honourDueClaims(now?: Date): Promise<number>;
  settleExpiredOffers(now?: Date): Promise<number>;
  listMarket(filter?: { visibility?: Visibility; basis?: Basis; limit?: number }): Promise<MarketRow[]>;
  getOffer(id: string): Promise<Offer | null>;
  getAttestation(id: string): Promise<Attestation | null>;
  getParty(key: string): Promise<Party | null>;
  registerParty(input: {
    key: string;
    kind?: PartyKind;
    label?: string | null;
    payoutAddress?: string | null;
    payoutNetwork?: string | null;
  }): Promise<Party>;
  leaseRequestRecord: typeof leaseRequestRecord;
  takeLease(input: { offerId: string; seederKey: string; sig: string }): Promise<Lease>;
  listLeasesFor(seederKey: string): Promise<Lease[]>;
  reportProof(input: {
    leaseId: string;
    period: number;
    kind: 'challenge' | 'probe';
    passed: boolean;
    verifierKey?: string | null;
    detail?: string | null;
    record?: unknown;
  }): Promise<{ lease: Lease; earnedUsd: string; alreadyRecorded: boolean }>;
}

/** The seedbox rental's hosts and what its renters keep on them. */
export interface HousePool {
  listHosts(): Promise<RentalHost[]>;
  listLiveTorrents(hostId: string): Promise<RentalTorrent[]>;
  listLiveTorrentsByInfohash(infohash: string): Promise<RentalTorrent[]>;
}

/** The part of TorlinkClient the house speaks. */
export interface HouseTorlink {
  status(): Promise<Map<string, TorlinkTorrent> | null>;
  add(magnet: string, options?: { seedTimeSeconds?: number }): Promise<{ ok: boolean; message: string; duplicate?: boolean }>;
  control(infohash: string, action: TorlinkAction, options?: { seedTimeSeconds?: number }): Promise<boolean>;
  tree(name: string): Promise<SizedTree | null>;
  /** Delete what was uploaded for a torrent that was never added. True when nothing is left. */
  uploadDiscard?(infohash: string): Promise<boolean>;
}

/** Where a member's own upload of a torrent went (../uploads/repository.ts). */
export interface HouseUploads {
  hostForInfohash(infohash: string): Promise<string | null>;
}

export interface HouseDeps {
  hub: HouseHub;
  pool: HousePool;
  repo: HouseRepo;
  /** Uploads members made for their own requests. Without it no torrent is ever found by upload. */
  uploads?: HouseUploads;
  /** Bytes the propagated copies take on each host, by host id. */
  copyBytes?: () => Promise<Map<string, number>>;
  /** A client for a host, or null when the host is inactive or not configured. */
  torlink: (host: RentalHost) => HouseTorlink | null;
  /** Does the host answer its /health right now? */
  isUp: (host: RentalHost) => Promise<boolean>;
  now: () => Date;
  env: EnvReader;
  log?: (message: string) => void;
}

export interface HouseTickSummary {
  /** False when the tick did nothing at all; `reason` says why. */
  ran: boolean;
  reason?: string;
  /** Claims moved to honoured, and offers settled at the end of their term. */
  honoured: number;
  settled: number;
  liveHosts: number;
  /** Listed offers the policy leaves for other seeders. */
  leftForOthers: number;
  leasesTaken: number;
  placed: number;
  /** Live leases with no host yet (none answered, or the add was refused). */
  unplaced: number;
  proofs: { passed: number; failed: number; waiting: number };
  /** Finished torrents a host had stopped seeding, started again this pass. */
  rearmed: number;
  /** Leases let go: the torrent deleted, or left for another holder. */
  released: number;
  deleted: number;
  /** Deletes a host did not acknowledge; tried again next tick. */
  deletesPending: number;
  errors: string[];
}

type Verdict = { kind: 'pass' | 'fail' | 'wait'; detail: string; facts?: Record<string, unknown> };

/**
 * What one pass knows about the pool. Liveness and each host's torrent list
 * are asked once per pass and shared by every lease on that host: with a
 * request per lease, one host that is down would cost a timeout per lease and
 * a pass over fifty leases would take minutes.
 */
interface Pass {
  /** When the pass began: the time on every reading it keeps. */
  at: Date;
  hosts: RentalHost[];
  /** Ids of the hosts that answered /health at the start of the pass. */
  up: Set<string>;
  torrents(host: RentalHost, client: HouseTorlink): Promise<Map<string, TorlinkTorrent> | null>;
  /** `<host id>:<infohash>` of torrents started again this pass (keepSeeding). */
  restarted: Set<string>;
}

function emptySummary(): HouseTickSummary {
  return {
    ran: true,
    honoured: 0,
    settled: 0,
    liveHosts: 0,
    leftForOthers: 0,
    leasesTaken: 0,
    placed: 0,
    unplaced: 0,
    proofs: { passed: 0, failed: 0, waiting: 0 },
    rearmed: 0,
    released: 0,
    deleted: 0,
    deletesPending: 0,
    errors: [],
  };
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** `measured` is more than OVERSIZE_PERCENT over `declared`, in integers. */
function tooBig(measured: number, declared: number): boolean {
  return BigInt(Math.round(measured)) * 100n > BigInt(Math.round(declared)) * BigInt(100 + OVERSIZE_PERCENT);
}

function oversize(measured: number, declared: number): string {
  return `the host holds ${measured} bytes but the offer declared ${declared}: more than ${OVERSIZE_PERCENT} percent over what was paid for`;
}

export function createHouseSeeder(deps: HouseDeps) {
  const { hub, pool, repo, env } = deps;
  const log = deps.log ?? ((line: string) => console.log(line));
  let saidInert = false;
  let running: Promise<HouseTickSummary> | null = null;

  /** Nothing configured is a quiet state, not an error: say it once, then stay out of the log. */
  function inert(reason: string): HouseTickSummary {
    if (!saidInert) {
      saidInert = true;
      log(`[openswarm-house] not running: ${reason}`);
    }
    return { ...emptySummary(), ran: false, reason };
  }

  /**
   * The host the house's last lease went to: where the round robin stands.
   * Read from the table once a pass (so the turn survives a restart and is the
   * same whichever process runs the pass), then kept here as leases are placed,
   * so two placed in one pass never depend on how their rows are ordered.
   */
  let turnAfter: string | null | undefined;

  /**
   * Whose turn it is among the live hosts: the one after the host that got the
   * last lease, in a fixed order (by id), wrapping at the end. A host that is
   * down is skipped and keeps its place in the order.
   */
  async function nextInTurn(live: RentalHost[]): Promise<RentalHost | null> {
    if (live.length === 0) return null;
    const order = [...live].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    if (turnAfter === undefined) turnAfter = await repo.lastPlacedHostId();
    const last = turnAfter;
    if (last === null) return order[0] ?? null;
    return order.find((host) => host.id > last) ?? order[0] ?? null;
  }

  /**
   * The live hosts with room for a NEW copy of this size. A host's `free_gb`
   * is what its operator says may still be filled (decimal GB); what the house
   * already keeps there comes off it, at the size measured, or at the size the
   * offer declared while the copy is still arriving. A host whose row states
   * nothing is not judged. Without this a request at the house maximum could
   * be handed, by turn, to a box with a tenth of that left.
   */
  async function withRoom(live: RentalHost[], sizeBytes: number): Promise<RentalHost[]> {
    if (live.every((host) => host.freeGb === null)) return live;
    const used = new Map<string, number>();
    const counted = new Set<string>();
    // Copies kept for other boxes' torrents take room too (src/lib/seedbox/copies).
    for (const [hostId, bytes] of (await deps.copyBytes?.().catch(() => null)) ?? []) used.set(hostId, bytes);
    // A table that cannot be read must not stop a lease from being placed.
    for (const row of await repo.listHeld().catch(() => [])) {
      const copy = `${row.hostId}:${row.infohash}`;
      if (counted.has(copy)) continue; // two leases on one copy share its bytes
      counted.add(copy);
      const bytes = row.measuredBytes ?? (await hub.getOffer(row.offerId).catch(() => null))?.sizeBytes ?? 0;
      used.set(row.hostId, (used.get(row.hostId) ?? 0) + bytes);
    }
    return live.filter((host) => host.freeGb === null || host.freeGb * 1e9 - (used.get(host.id) ?? 0) >= sizeBytes);
  }

  /** The house party, registered as a bit with somewhere to be paid, on first use. */
  async function ensureParty(key: string): Promise<void> {
    const party = await hub.getParty(key);
    if (party && party.kind === 'bit' && party.payoutAddress) return;
    await hub.registerParty({
      key,
      kind: 'bit',
      label: HOUSE_LABEL,
      payoutAddress: HOUSE_PAYOUT.address,
      payoutNetwork: HOUSE_PAYOUT.network,
    });
  }

  /**
   * Where a torrent goes: the live host that already holds it for a lease, else
   * the one its requester uploaded the files to, else the one that holds it for
   * a renter, else the live host with room for it whose turn it is. Null when
   * no live host holds it and none has the room.
   *
   * The upload comes before the turn for the reason it exists: a torrent a
   * member made from their own files has no swarm, so the only copy in the
   * world besides theirs is on the box they sent it to. Placed anywhere else,
   * the lease would wait out its fetch grace at zero percent and fail.
   */
  async function chooseHost(infohash: string, live: RentalHost[], sizeBytes: number): Promise<RentalHost | null> {
    const byId = (id: string): RentalHost | undefined => live.find((host) => host.id === id);
    for (const row of await repo.listHeldByInfohash(infohash)) {
      const host = byId(row.hostId);
      if (host) return host;
    }
    // A table that cannot be read must not stop a lease from being placed.
    const uploadedTo = deps.uploads ? await deps.uploads.hostForInfohash(infohash).catch(() => null) : null;
    const uploadHost = uploadedTo ? byId(uploadedTo) : undefined;
    if (uploadHost) return uploadHost;
    for (const rented of await pool.listLiveTorrentsByInfohash(infohash)) {
      const host = rented.status === 'conflict' ? undefined : byId(rented.hostId);
      if (host) return host;
    }
    return nextInTurn(await withRoom(live, sizeBytes));
  }

  /** Everybody else who needs this torrent kept on this host. */
  async function otherHolders(row: HouseLease): Promise<{ leases: boolean; renters: boolean }> {
    const leases = (await repo.listHeldByInfohash(row.infohash)).some(
      (other) => other.hostId === row.hostId && other.leaseId !== row.leaseId
    );
    const renters = (await pool.listLiveTorrents(row.hostId)).some((rented) => rented.infohash === row.infohash);
    return { leases, renters };
  }

  async function place(lease: Lease, live: RentalHost[], at: Date, summary: HouseTickSummary): Promise<void> {
    const offer = await hub.getOffer(lease.offerId);
    const attestation = offer ? await hub.getAttestation(offer.attestationId) : null;
    const infohash = attestation?.subject.infohashV1;
    if (!offer || !infohash) return;

    const host = await chooseHost(infohash, live, offer.sizeBytes);
    const client = host ? deps.torlink(host) : null;
    if (!host || !client) {
      summary.unplaced += 1;
      return;
    }

    // torlink counts the limit from when the download finished. A copy this
    // host already holds finished some time after its first row here was
    // written, so measuring from that row can only make the limit longer than
    // needed, never shorter. Another lease on the same copy keeps its own
    // longer limit: the copy is shared, so the longest need wins.
    const sharing = (await repo.listHeldByInfohash(infohash)).filter((row) => row.hostId === host.id);
    const rented = (await pool.listLiveTorrents(host.id)).filter((row) => row.infohash === infohash);
    const since = Math.min(at.getTime(), ...[...sharing, ...rented].map((row) => Date.parse(row.createdAt)).filter(Number.isFinite));
    const covering = Math.ceil((Date.parse(lease.endsAt) - since) / 1000) + SEED_MARGIN_HOURS * 3600;
    const seedTimeSeconds = Math.max(covering, ...sharing.map((row) => row.seedTimeSeconds));

    const magnet = torlinkMagnet(`magnet:?${offer.trackers.map((tracker) => `tr=${encodeURIComponent(tracker)}`).join('&')}`, infohash);
    const sent = await client.add(magnet, { seedTimeSeconds });
    if (!sent.ok) {
      summary.unplaced += 1;
      summary.errors.push(`lease ${lease.id}: ${sent.message}`);
      return;
    }
    if (sent.duplicate) {
      // The host already had it, and /add does not touch the limit of a torrent
      // it already has. Under the daemon's two hour default this copy may have
      // stopped seeding long ago, so set the limit and start it again.
      await client.control(infohash, 'seed-time', { seedTimeSeconds });
      await client.control(infohash, 'start-seed');
    }
    await repo.place({ leaseId: lease.id, offerId: offer.id, hostId: host.id, infohash, seedTimeSeconds });
    turnAfter = host.id;
    summary.placed += 1;
  }

  /**
   * Make the host's own limit for this torrent reach past the end of the
   * lease. The limit set at placement is a calculation; what torlink reports
   * (`seedUntil`) is the fact, so each period the two are compared and a limit
   * that would fall short is extended by exactly the shortfall.
   */
  async function coverLease(client: HouseTorlink, row: HouseLease, entry: TorlinkTorrent, lease: Lease): Promise<void> {
    if (entry.seedTimeMs === 0) return; // never stops
    const target = Date.parse(lease.endsAt) + SEED_MARGIN_HOURS * 3_600_000;
    if (typeof entry.seedUntil === 'number' && entry.seedUntil >= target) return;
    const seedTimeSeconds =
      typeof entry.seedUntil === 'number' && typeof entry.seedTimeMs === 'number'
        ? Math.ceil((entry.seedTimeMs + target - entry.seedUntil) / 1000)
        : row.seedTimeSeconds; // no limit of its own yet: the daemon default would stop it
    if (!(await client.control(row.infohash, 'seed-time', { seedTimeSeconds }))) return;
    if (seedTimeSeconds !== row.seedTimeSeconds) await repo.update(row.leaseId, { seedTimeSeconds });
  }

  /**
   * Keep a held, finished torrent seeding: make its own seed limit reach past
   * the lease, then start it again if its host has stopped seeding it. On
   * every pass, in that order.
   *
   * Our daemons run with `--seed-time 2h` and torlink's reaper counts from when
   * the download FINISHED, not from when seeding last started. So `start-seed`
   * alone does not buy two more hours: on a torrent already past the limit the
   * reaper stops it again at its next sweep, thirty seconds at most. That is
   * what a paid lease did on 2026-12-29 under @profullstack/torlink 1.5.1,
   * which has no limit per torrent at all (`seedTime` on /add ignored, the
   * `seed-time` action "unknown-action"): this function started it every five
   * minutes, the daemon stopped it every time, and it seeded for about twenty
   * seconds of each pass while the page said "started again automatically".
   * The hosts were moved to 1.13.0 that day, which has the limit.
   *
   * The limit is asserted on every pass, not only when a verdict is due,
   * because a torrent can lose it between verdicts: anything that adds the same
   * torrent to the host again without a limit (a renter, a hand on the box)
   * replaces its entry, and a proof period is a long time to seed in bursts.
   * The limit goes first because a restart under a short limit is undone
   * before anyone can connect.
   *
   * On a daemon that has no per-torrent limit the `seed-time` call fails, the
   * restart does not hold, and the period fails in `probe`. That is the honest
   * outcome: held but not served is not what was paid for.
   */
  async function keepSeeding(row: HouseLease, lease: Lease, pass: Pass, summary: HouseTickSummary): Promise<void> {
    const host = pass.hosts.find((candidate) => candidate.id === row.hostId);
    const client = host ? deps.torlink(host) : null;
    if (!host || !client || !pass.up.has(host.id)) return;
    const listed = await pass.torrents(host, client);
    const entry = listed?.get(row.infohash);
    // What the host says right now, kept for the offer's page (stats.ts). Only
    // when the host answered: an unread host leaves the last reading and its
    // time as they are, which is how the page shows a host that went quiet. A
    // reading that cannot be saved must not cost the lease its verdict. A torrent
    // placed during this very pass is not in what the pass read before it was
    // sent, so its absence there says nothing and is not kept as `missing`.
    if (listed && (entry || Date.parse(row.createdAt) < pass.at.getTime())) {
      await repo
        .recordSeen(row.leaseId, {
          status: entry ? entry.status : 'missing',
          peers: entry ? entry.peers : 0,
          progress: entry ? entry.progress : 0,
          uploadedBytes: entry && typeof entry.uploaded === 'number' ? entry.uploaded : null,
          at: pass.at.toISOString(),
        })
        .catch(() => undefined);
    }
    if (!entry || !entry.complete) return;
    await coverLease(client, row, entry, lease);
    if (entry.status === 'seeding') return;
    if (await client.control(row.infohash, 'start-seed')) {
      summary.rearmed += 1;
      // What this pass read is now out of date for the verdict below.
      pass.restarted.add(`${host.id}:${row.infohash}`);
    }
  }

  /** One period's verdict for one lease, from what the host reports right now. */
  async function probe(
    lease: Lease,
    offer: Offer,
    row: HouseLease | null,
    pass: Pass,
    timing: { elapsedMs: number; intoPeriodMs: number; everyMs: number }
  ): Promise<Verdict> {
    const inGrace = timing.elapsedMs < FETCH_GRACE_HOURS * 3_600_000;
    // Not knowing is not passing, but one unanswered request is not proof the
    // torrent is gone either. A verdict is final for its period, and two
    // failures in a row end the lease and delete the data, so a host that
    // cannot be read is asked again until half the period has gone and only
    // then failed.
    const undecided = (why: string): Verdict =>
      timing.intoPeriodMs * 2 < timing.everyMs
        ? { kind: 'wait', detail: why }
        : { kind: 'fail', detail: `${why} in the first half of the period` };

    if (!row || row.status !== 'held') {
      return inGrace
        ? { kind: 'wait', detail: 'not placed on a host yet' }
        : { kind: 'fail', detail: `no host took this torrent within the ${FETCH_GRACE_HOURS} hour fetch grace` };
    }

    const host = pass.hosts.find((candidate) => candidate.id === row.hostId);
    const client = host ? deps.torlink(host) : null;
    if (!host || !client) return undecided('the host is not configured');
    const torrents = pass.up.has(host.id) ? await pass.torrents(host, client) : null;
    if (!torrents) return undecided('the host did not answer');

    const entry = torrents.get(row.infohash);
    if (!entry) return { kind: 'fail', detail: 'the torrent is no longer on the host', facts: { host: host.id } };
    const facts = { host: host.id, status: entry.status, progress: entry.progress, peers: entry.peers };

    const measure = async (): Promise<number | null> => {
      const tree = entry.name ? await client.tree(entry.name) : null;
      return tree ? tree.totalBytes : null;
    };

    if (!entry.complete) {
      // What is on disk only grows toward the real size, so being over the
      // declared size is already proof while it downloads. A magnet's size is
      // the requester's word; this is where a wrong one is caught before it
      // fills a disk our renters also use.
      const soFar = await measure();
      if (soFar !== null && tooBig(soFar, offer.sizeBytes)) {
        const others = await otherHolders(row);
        if (!others.leases && !others.renters) await client.control(row.infohash, 'pause');
        return { kind: 'fail', detail: `${oversize(soFar, offer.sizeBytes)}; the download was stopped`, facts: { ...facts, bytes: soFar } };
      }
      if (entry.status === 'failed') return { kind: 'fail', detail: 'the download failed on the host', facts };
      const percent = Math.round(entry.progress);
      return inGrace
        ? { kind: 'wait', detail: `still downloading (${percent} percent)` }
        : { kind: 'fail', detail: `still downloading after the ${FETCH_GRACE_HOURS} hour fetch grace (${percent} percent)`, facts };
    }

    // Finished. The size is a fact from here on, so it is measured once and kept.
    let bytes = row.measuredBytes;
    if (bytes === null) {
      bytes = await measure();
      if (bytes === null) return undecided('the files could not be measured');
      await repo.update(row.leaseId, { measuredBytes: bytes });
    }
    if (tooBig(bytes, offer.sizeBytes)) return { kind: 'fail', detail: oversize(bytes, offer.sizeBytes), facts: { ...facts, bytes } };

    // The torrent's seed limit was brought up to the lease by keepSeeding, which
    // runs before this on every pass.
    if (entry.status !== 'seeding') {
      // Held but not served is not what was paid for, and it is also what the
      // daemon's own two hour limit looks like (see keepSeeding, which has just
      // started it again where it could). So this pass gives no verdict: the
      // next one reads the host afresh and passes it if it is seeding. If half
      // the period goes by and it still is not, the period fails.
      const restarted = pass.restarted.has(`${host.id}:${row.infohash}`);
      return undecided(
        restarted
          ? `the host holds the files but had stopped seeding them (${entry.status}); seeding was started again`
          : `the host holds the files but is not seeding them (${entry.status}) and would not start again`
      );
    }
    return { kind: 'pass', detail: `seeding ${bytes} bytes to ${entry.peers} peers`, facts: { ...facts, bytes } };
  }

  async function verify(lease: Lease, pass: Pass, at: Date, summary: HouseTickSummary): Promise<void> {
    const offer = await hub.getOffer(lease.offerId);
    if (!offer) return;
    const everyMs = offer.proofEveryHours * 3_600_000;
    const elapsedMs = at.getTime() - Date.parse(lease.startsAt);
    if (!(everyMs > 0) || elapsedMs < 0) return;
    const period = Math.floor(elapsedMs / everyMs);

    const row = await repo.get(lease.id);
    // Every pass, verdict due or not: see keepSeeding.
    if (row && row.status === 'held') await keepSeeding(row, lease, pass, summary);
    // This period already has its verdict; the host is not asked for one again.
    if (row && row.lastPeriod !== null && row.lastPeriod >= period) return;

    const verdict = await probe(lease, offer, row, pass, { elapsedMs, intoPeriodMs: elapsedMs - period * everyMs, everyMs });
    if (verdict.kind === 'wait') {
      summary.proofs.waiting += 1;
      return;
    }
    const reported = await hub.reportProof({
      leaseId: lease.id,
      period,
      kind: 'probe',
      passed: verdict.kind === 'pass',
      // No verifier key: this is the hub reading its own box, not a third party's signed verdict.
      verifierKey: null,
      detail: verdict.detail,
      record: { verifier: 'house', method: 'torlink-status', checkedAt: at.toISOString(), ...verdict.facts },
    });
    if (row) await repo.update(lease.id, { lastPeriod: period });
    if (!reported.alreadyRecorded) summary.proofs[verdict.kind === 'pass' ? 'passed' : 'failed'] += 1;
  }

  /** Why a lease no longer needs its torrent, or null while it still does. */
  function over(lease: Lease | undefined, at: Date): string | null {
    if (!lease) return 'the lease no longer exists';
    if (lease.status === 'voided') return 'the lease was voided';
    if (lease.status === 'ended' || lease.status === 'abandoned') return `the lease ${lease.status}`;
    if (Date.parse(lease.endsAt) <= at.getTime()) return 'the lease ran its term';
    return null;
  }

  /**
   * Let a finished lease's torrent go. It is deleted from the host unless
   * another lease or a renter's row on that host still needs the infohash,
   * which is removeTorrent's rule in the rental service seen from this side.
   */
  async function release(row: HouseLease, reason: string, pass: Pass, at: Date, summary: HouseTickSummary): Promise<void> {
    const host = pass.hosts.find((candidate) => candidate.id === row.hostId);
    // A host that did not answer /health is not asked to delete anything this pass.
    const client = host && pass.up.has(host.id) ? deps.torlink(host) : null;
    const others = await otherHolders(row);
    if (others.leases || others.renters) {
      // Only renters left: hand the torrent back to the daemon's own default.
      if (!others.leases && client) await client.control(row.infohash, 'seed-time');
      await repo.release(row.leaseId, `${reason}; the copy stays for ${others.leases ? 'another lease' : 'a renter'}`, at);
      summary.released += 1;
      return;
    }
    // A delete nobody acknowledged is not a delete: the row stays held and the
    // next tick asks again, so a torrent is never forgotten on a host that was
    // down when its lease ended.
    if (!client || !(await client.control(row.infohash, 'delete'))) {
      summary.deletesPending += 1;
      return;
    }
    // Files a member started uploading and never finished are not in torlink's
    // queue, so the delete above does not see them. Best effort: a host that
    // predates uploads answers 404, which is "nothing of it here".
    await client.uploadDiscard?.(row.infohash).catch(() => false);
    await repo.release(row.leaseId, `${reason}; the torrent was deleted`, at);
    summary.released += 1;
    summary.deleted += 1;
  }

  async function run(): Promise<HouseTickSummary> {
    const privateKey = env('OPENSWARM_HOUSE_SEEDER_KEY')?.trim();
    if (!privateKey) return inert('OPENSWARM_HOUSE_SEEDER_KEY is not set');
    // Never echo the value: it is a private key even when it is malformed.
    if (!isPrivateKey(privateKey)) return inert('OPENSWARM_HOUSE_SEEDER_KEY is not 64 lowercase hex characters');
    const key = publicKeyOf(privateKey);

    const summary = emptySummary();
    const at = deps.now();
    turnAfter = undefined;
    const guard = async (what: string, work: () => Promise<void>): Promise<void> => {
      try {
        await work();
      } catch (error) {
        summary.errors.push(`${what}: ${message(error)}`);
      }
    };

    // 1. The hub's own housekeeping, which nothing else runs.
    summary.honoured = await hub.honourDueClaims(at);
    summary.settled = await hub.settleExpiredOffers(at);
    await ensureParty(key);

    const hosts = await pool.listHosts();
    const answering = await Promise.all(hosts.map((host) => (deps.torlink(host) ? deps.isUp(host) : false)));
    const live = hosts.filter((_, index) => answering[index]);
    summary.liveHosts = live.length;
    const asked = new Map<string, Promise<Map<string, TorlinkTorrent> | null>>();
    const pass: Pass = {
      at,
      hosts,
      up: new Set(live.map((host) => host.id)),
      torrents: (host, client) => {
        if (!asked.has(host.id)) asked.set(host.id, client.status());
        return asked.get(host.id) as Promise<Map<string, TorlinkTorrent> | null>;
      },
      restarted: new Set(),
    };

    // 2. Take what the policy allows. One lease per offer, ever: the hub keeps
    //    a seeder's ended lease against the offer, so an offer the house once
    //    lost is not taken a second time.
    //    A market that cannot be read stops this step only: the leases the
    //    house already holds are still verified and cleaned up below.
    await guard('market', async () => {
      const taken = new Set((await hub.listLeasesFor(key)).map((lease) => lease.offerId));
      for (const row of await hub.listMarket({ visibility: 'public', limit: 100 })) {
        if (row.slotsFree < 1 || taken.has(row.offer.id)) continue;
        const verdict = housePolicy({ visibility: row.visibility, basis: row.basis, subject: row.subject, sizeBytes: row.offer.sizeBytes }, env);
        if (!verdict.ok) {
          summary.leftForOthers += 1;
          continue;
        }
        // A lease the house cannot place would only collect failures.
        if (live.length === 0) continue;
        // Nor one no live host has the room for: it stays on the market for a seeder that has.
        const infohash = row.subject.infohashV1;
        if (!infohash || !(await chooseHost(infohash, live, row.offer.sizeBytes))) {
          summary.leftForOthers += 1;
          continue;
        }
        await guard(`offer ${row.offer.id}`, async () => {
          const sig = signRecord(hub.leaseRequestRecord(row.offer.id, key), privateKey).sig;
          await hub.takeLease({ offerId: row.offer.id, seederKey: key, sig });
          summary.leasesTaken += 1;
        });
      }
    });

    // 3. Place every live lease that has no host yet: the ones just taken, and
    //    any whose add was refused or interrupted on an earlier tick.
    const current = (await hub.listLeasesFor(key)).filter(
      (lease) => LIVE.includes(lease.status) && Date.parse(lease.endsAt) > at.getTime()
    );
    for (const lease of current) {
      await guard(`lease ${lease.id}`, async () => {
        if (!(await repo.get(lease.id))) await place(lease, live, at, summary);
      });
    }

    // 4. Verify and report.
    for (const lease of current) {
      await guard(`lease ${lease.id}`, () => verify(lease, pass, at, summary));
    }

    // 5. Clean up, reading the leases again: step 4 may just have ended one.
    const leases = new Map((await hub.listLeasesFor(key)).map((lease) => [lease.id, lease]));
    for (const row of await repo.listHeld()) {
      const reason = over(leases.get(row.leaseId), at);
      if (reason) await guard(`lease ${row.leaseId}`, () => release(row, reason, pass, at, summary));
    }

    return summary;
  }

  /** One pass. Concurrent calls share a run: two crons at once must not take a lease twice. */
  function tick(): Promise<HouseTickSummary> {
    if (!running) {
      running = run().finally(() => {
        running = null;
      });
    }
    return running;
  }

  return { tick };
}

export type HouseSeeder = ReturnType<typeof createHouseSeeder>;
