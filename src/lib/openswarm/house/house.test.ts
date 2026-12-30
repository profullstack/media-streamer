/**
 * The house seeder, driven through whole leases.
 *
 * Nothing here is mocked below the edges: the hub's real functions run against
 * an in-memory database (testing/memory-db.ts), the real TorlinkClient talks to
 * fake hosts (testing/fake-torlink.ts), and a request is posted and paid the
 * way the site does it. So a lease in these tests is taken with a signature
 * `takeLease` really verifies, and a proof is paid by `reportProof` itself.
 *
 * The clock is faked. No test opens a socket, reads the real environment, or
 * can reach the torlink daemon that runs on the box the suite runs on.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ db: null as unknown }));
vi.mock('@/lib/supabase', () => ({ createServerClient: () => state.db }));
vi.mock('@/lib/coinpayportal/client', () => ({ getCoinPayPortalClient: () => ({}) }));

import { connectHost } from '@/lib/seedbox/rental/hosts';
import { MemoryRentalRepo } from '@/lib/seedbox/rental/memory-repo';
import { TorlinkClient } from '@/lib/seedbox/rental/torlink';
import type { RequesterKey } from '../account-key';
import { handleOfferWebhook, postHire } from '../hire';
import { periodEarnings } from '../lanes';
import { toMicros } from '../records';
import * as hub from '../service';
import { generatePrivateKey, publicKeyOf, signRecord } from '../signing';
import { FakeHost, hostRow, poolFetch } from '../testing/fake-torlink';
import { MemoryDb } from '../testing/memory-db';
import { supabaseHouseRepo } from './repository';
import { FETCH_GRACE_HOURS, HOUSE_LABEL, SEED_MARGIN_HOURS, createHouseSeeder, type HouseHub } from './seeder';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const HASH = 'a'.repeat(40);
const OTHER_HASH = 'b'.repeat(40);
const GIB = 1024 ** 3;
const HOUR = 3_600_000;
const T0 = Date.parse('2026-12-29T00:00:00.000Z');

/** Move the clock to `hours` after the request was posted. */
const at = (hours: number): void => {
  vi.setSystemTime(T0 + hours * HOUR);
};

function world() {
  const db = new MemoryDb();
  state.db = db;
  const alpha = new FakeHost('alpha');
  const beta = new FakeHost('beta');
  const rows = [hostRow(alpha), hostRow(beta)];
  const pool = new MemoryRentalRepo();
  pool.hosts = rows.map((row) => row.host);

  const housePrivate = generatePrivateKey();
  const env: Record<string, string | undefined> = {
    ...rows[0].env,
    ...rows[1].env,
    OPENSWARM_HOUSE_SEEDER_KEY: housePrivate,
  };
  const read = (name: string): string | undefined => env[name];
  const fetchImpl = poolFetch([alpha, beta]);
  const logs: string[] = [];

  // The hub's real functions, in an object a test can wrap one of.
  const houseHub: HouseHub = {
    honourDueClaims: hub.honourDueClaims,
    settleExpiredOffers: hub.settleExpiredOffers,
    listMarket: hub.listMarket,
    getOffer: hub.getOffer,
    getAttestation: hub.getAttestation,
    getParty: hub.getParty,
    registerParty: hub.registerParty,
    leaseRequestRecord: hub.leaseRequestRecord,
    takeLease: hub.takeLease,
    listLeasesFor: hub.listLeasesFor,
    reportProof: hub.reportProof,
  };

  const seeder = createHouseSeeder({
    hub: houseHub,
    pool,
    repo: supabaseHouseRepo,
    torlink: (host) => {
      const conn = connectHost(host, read);
      return conn ? new TorlinkClient(conn, fetchImpl) : null;
    },
    isUp: async (host) => {
      const conn = connectHost(host, read);
      if (!conn) return false;
      try {
        return (await fetchImpl(`${conn.http.baseUrl}/health`)).ok;
      } catch {
        return false;
      }
    },
    now: () => new Date(),
    env: read,
    log: (line) => logs.push(line),
  });

  // A member's requester key, standing in for the vault-sealed one.
  const memberPrivate = generatePrivateKey();
  const member: RequesterKey = { publicKey: publicKeyOf(memberPrivate), sign: (record) => signRecord(record, memberPrivate) };
  let payments = 0;
  const deps = {
    env: read,
    keyFor: async () => member,
    createPayment: async () => {
      payments += 1;
      return { payment: { id: `pay-${payments}` }, paymentUrl: `https://coinpayportal.com/pay/pay-${payments}` };
    },
  };

  // The site's form refuses a request our seedboxes will not take (nobody pays
  // for something no seeder holds). The hub's raw API takes no such view, and a
  // stranger's key can still post one there, so these tests post under a policy
  // that accepts everything and let each test's own env decide what the HOUSE
  // does with the offer once it is on the market.
  const postingDeps = {
    ...deps,
    env: (name: string): string | undefined =>
      name === 'OPENSWARM_HOUSE_BASES'
        ? 'own,licensed,open-license,public-domain,personal'
        : name === 'OPENSWARM_HOUSE_MAX_GIB'
          ? '1000000'
          : read(name),
  };

  /** Post a request (see postingDeps), and return the offer it made. */
  async function request(overrides: Record<string, unknown> = {}): Promise<string> {
    const posted = await postHire(
      ACCOUNT,
      {
        magnet: `magnet:?xt=urn:btih:${HASH}&dn=dataset&tr=udp%3A%2F%2Ftracker.test%3A1337`,
        sizeBytes: 2 * GIB,
        description: 'A public dataset',
        basis: 'open-license',
        license: 'CC-BY-4.0',
        days: 30,
        consent: true,
        ...overrides,
      },
      postingDeps
    );
    return posted.offerId;
  }

  /** CoinPay confirms the payment the last checkout for this offer made. */
  async function pay(offerId: string): Promise<void> {
    const paymentId = (await hub.offerPaymentId(offerId)) as string;
    const outcome = await handleOfferWebhook({ type: 'payment.confirmed', paymentId, metadata: { offerId } });
    expect(outcome.action).toBe('paid');
  }

  const houseKey = publicKeyOf(housePrivate);
  const leases = () => hub.listLeasesFor(houseKey);
  const held = (id: string) => supabaseHouseRepo.get(id);

  return { db, alpha, beta, pool, env, logs, seeder, houseHub, request, pay, houseKey, housePrivate, leases, held, member };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  at(0);
  // Most of these walk a lease through a day-long claim window, which an open
  // basis only has when the hub is configured to give it one. What happens by
  // default (no window: paid for, then seeded on the next pass) is under
  // "seeding as soon as it is paid for".
  vi.stubEnv('OPENSWARM_OPEN_CLAIM_HOURS', '24');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe('a lease from request to its end', () => {
  it('waits for the money and the claim window, then seeds, proves, fails and cleans up', async () => {
    const w = world();
    const offerId = await request(w);

    // Posted but unpaid: the house has nothing to take.
    let tick = await w.seeder.tick();
    expect(tick).toMatchObject({ ran: true, honoured: 0, leasesTaken: 0, liveHosts: 2 });
    expect((await hub.getOffer(offerId))?.status).toBe('unpaid');

    // Paid, but the claim is still inside its window, so it is not listed.
    await w.pay(offerId);
    expect((await hub.getOffer(offerId))?.status).toBe('pending');
    at(1);
    tick = await w.seeder.tick();
    expect(tick).toMatchObject({ honoured: 0, leasesTaken: 0 });
    expect(w.alpha.adds).toHaveLength(0);
    expect(w.beta.adds).toHaveLength(0);

    // The window passes. The claim is honoured, the offer is listed, and the
    // house takes it, on the host whose turn it is (the first, nothing placed yet).
    at(25);
    tick = await w.seeder.tick();
    expect(tick).toMatchObject({ honoured: 1, leasesTaken: 1, placed: 1, proofs: { passed: 0, failed: 0, waiting: 1 } });
    expect((await hub.getOffer(offerId))?.status).toBe('active');

    const [lease] = await w.leases();
    expect(lease).toMatchObject({ offerId, status: 'fetching', lane: 'h2b', slot: 1 });
    const row = await w.held(lease.id);
    expect(row).toMatchObject({ hostId: 'host-alpha', infohash: HASH, status: 'held' });

    // The house registered itself as a bit with somewhere to be paid.
    expect(await hub.getParty(w.houseKey)).toMatchObject({ kind: 'bit', label: HOUSE_LABEL, payoutNetwork: 'internal' });

    // One copy, on one host, with the trackers the request carried and a seed
    // time that outlasts the lease (the daemons would stop it after two hours).
    expect(w.beta.adds).toHaveLength(0);
    expect(w.alpha.adds).toHaveLength(1);
    const [added] = w.alpha.adds;
    expect(added.magnet).toBe(`magnet:?xt=urn:btih:${HASH}&tr=${encodeURIComponent('udp://tracker.test:1337')}`);
    const leaseSeconds = (Date.parse(lease.endsAt) - Date.now()) / 1000;
    expect(added.seedTime).toBe(leaseSeconds + SEED_MARGIN_HOURS * 3600);
    // The term runs from the end of the claim window, so all 30 days can be worked.
    expect(Date.parse(lease.endsAt)).toBe(T0 + 24 * HOUR + 30 * 24 * HOUR);

    // The download finishes. The first period is proven and paid, once.
    w.alpha.finish(HASH, 'dataset', 2 * GIB);
    at(26);
    tick = await w.seeder.tick();
    expect(tick.proofs).toEqual({ passed: 1, failed: 0, waiting: 0 });
    const offer = await hub.getOffer(offerId);
    const perPeriod = periodEarnings({ priceUsdPerGibMonth: lease.priceUsdPerGibMonth, sizeBytes: 2 * GIB, everyHours: 6 });
    expect((await w.leases())[0]).toMatchObject({ status: 'proven', periodsProven: 1, earnedUsd: perPeriod });
    expect(offer?.spentUsd).toBe(perPeriod);

    // The same period is not asked about, or paid, twice.
    at(27);
    tick = await w.seeder.tick();
    expect(tick.proofs).toEqual({ passed: 0, failed: 0, waiting: 0 });
    expect((await w.leases())[0].periodsProven).toBe(1);

    // The next period passes too.
    at(31.5);
    tick = await w.seeder.tick();
    expect(tick.proofs.passed).toBe(1);
    expect((await w.leases())[0].periodsProven).toBe(2);

    // The torrent disappears from the host. One failed period lapses the
    // lease; nothing is deleted yet, because a lapse can be recovered from.
    w.alpha.lose(HASH);
    at(37.5);
    tick = await w.seeder.tick();
    expect(tick).toMatchObject({ proofs: { passed: 0, failed: 1, waiting: 0 }, released: 0, deleted: 0 });
    expect((await w.leases())[0]).toMatchObject({ status: 'lapsed', periodsFailed: 1 });
    expect(w.db.rows('openswarm_proofs').at(-1)).toMatchObject({ passed: false, kind: 'probe', detail: 'the torrent is no longer on the host' });

    // A second failure in a row ends it, and the house lets the torrent go.
    at(43.5);
    tick = await w.seeder.tick();
    expect(tick).toMatchObject({ proofs: { passed: 0, failed: 1, waiting: 0 }, released: 1, deleted: 1 });
    expect((await w.leases())[0].status).toBe('ended');
    expect(w.alpha.controls.at(-1)).toEqual({ id: HASH, action: 'delete' });
    expect(await w.held(lease.id)).toMatchObject({ status: 'released', releaseReason: 'the lease ended; the torrent was deleted' });

    // The house does not take the same offer a second time, and asks the host nothing more.
    at(49.5);
    const controls = w.alpha.controls.length;
    tick = await w.seeder.tick();
    expect(tick).toMatchObject({ leasesTaken: 0, placed: 0, released: 0 });
    expect(w.alpha.controls).toHaveLength(controls);

    // Standing and balance are the hub's own arithmetic on what was reported.
    const party = await hub.getParty(w.houseKey);
    expect(party).toMatchObject({ proven: 2, failed: 2 });
    expect(toMicros(party?.balanceUsd ?? '0.000000')).toBe(toMicros(perPeriod) * 2n);
  });

  it('settles an offer at the end of its term and deletes the torrent', async () => {
    const w = world();
    const offerId = await request(w, { days: 1 });
    await w.pay(offerId);
    at(25);
    await w.seeder.tick();
    w.alpha.finish(HASH, 'dataset', 2 * GIB);
    at(26);
    expect((await w.seeder.tick()).proofs.passed).toBe(1);

    // A one day term ends 48 hours after posting: 24 of window, 24 of seeding.
    at(48.5);
    const tick = await w.seeder.tick();
    expect(tick).toMatchObject({ settled: 1, released: 1, deleted: 1 });
    expect((await hub.getOffer(offerId))?.status).toBe('settled');
    expect((await w.leases())[0].status).toBe('ended');
    expect(w.alpha.has(HASH)).toBe(false);
  });
});

describe('what the house will and will not take', () => {
  it('never takes an offer outside the policy, and leaves it listed for others', async () => {
    const w = world();
    const offerId = await request(w, { basis: 'own', license: undefined });
    await w.pay(offerId);
    at(25);
    const tick = await w.seeder.tick();
    expect(tick).toMatchObject({ honoured: 1, leftForOthers: 1, leasesTaken: 0, placed: 0 });
    expect(await w.leases()).toHaveLength(0);
    expect([...w.alpha.adds, ...w.beta.adds]).toHaveLength(0);
    // Not failed or hidden: it is still on the market with its slot free.
    const [listed] = await hub.listMarket();
    expect(listed).toMatchObject({ basis: 'own', slotsFree: 1 });
    expect(listed.offer.status).toBe('pending');
  });

  it('reads its bases from OPENSWARM_HOUSE_BASES, and a list naming nothing valid takes nothing', async () => {
    const w = world();
    const offerId = await request(w, { basis: 'own', license: undefined });
    await w.pay(offerId);
    at(25);

    w.env.OPENSWARM_HOUSE_BASES = 'everything, anything';
    expect((await w.seeder.tick()).leasesTaken).toBe(0);

    w.env.OPENSWARM_HOUSE_BASES = 'own, open-license';
    expect((await w.seeder.tick()).leasesTaken).toBe(1);
  });

  it('leaves a request larger than the house takes', async () => {
    const w = world();
    w.env.OPENSWARM_HOUSE_MAX_GIB = '1';
    const offerId = await request(w);
    await w.pay(offerId);
    at(25);
    expect(await w.seeder.tick()).toMatchObject({ leftForOthers: 1, leasesTaken: 0 });
  });

  it('does nothing at all without the house key, and says so once', async () => {
    const w = world();
    const offerId = await request(w);
    await w.pay(offerId);
    at(25);
    delete w.env.OPENSWARM_HOUSE_SEEDER_KEY;

    const first = await w.seeder.tick();
    const second = await w.seeder.tick();
    expect(first).toMatchObject({ ran: false, reason: 'OPENSWARM_HOUSE_SEEDER_KEY is not set', honoured: 0, leasesTaken: 0 });
    expect(second.ran).toBe(false);
    expect(w.logs).toEqual(['[openswarm-house] not running: OPENSWARM_HOUSE_SEEDER_KEY is not set']);
    // Inert means inert: the claim was not even honoured.
    expect(w.db.rows('openswarm_attestations')[0].status).toBe('claimed');
    expect(w.db.rows('openswarm_parties').some((party) => party.kind === 'bit')).toBe(false);
    expect([...w.alpha.adds, ...w.beta.adds]).toHaveLength(0);
  });

  it('refuses a malformed key without ever printing it', async () => {
    const w = world();
    w.env.OPENSWARM_HOUSE_SEEDER_KEY = 'not-a-key-but-still-a-secret';
    const tick = await w.seeder.tick();
    expect(tick.ran).toBe(false);
    expect(JSON.stringify([tick, w.logs])).not.toContain('not-a-key-but-still-a-secret');
  });
});

describe('seeding as soon as it is paid for', () => {
  beforeEach(() => {
    // The default: an open basis has no claim window.
    vi.stubEnv('OPENSWARM_OPEN_CLAIM_HOURS', '');
  });

  it('takes a paid open-licence request on the very next pass, with nobody accepting it and no day of waiting', async () => {
    const w = world();
    const offerId = await request(w);
    expect(w.db.rows('openswarm_attestations')[0].status).toBe('honoured');

    // Posted but unpaid: nothing is taken or seeded.
    expect(await w.seeder.tick()).toMatchObject({ ran: true, honoured: 0, leasesTaken: 0, placed: 0 });
    expect([...w.alpha.adds, ...w.beta.adds]).toHaveLength(0);

    // The payment lands. The same minute's pass takes the lease and sends the
    // torrent to a seedbox: the claim was honoured when it was written.
    await w.pay(offerId);
    const tick = await w.seeder.tick();
    expect(tick).toMatchObject({ honoured: 0, leasesTaken: 1, placed: 1, proofs: { passed: 0, failed: 0, waiting: 1 } });
    expect((await hub.getOffer(offerId))?.status).toBe('active');
    expect(w.alpha.adds).toHaveLength(1);

    // The term runs from the moment it was posted: thirty days, none of them spent waiting.
    const [lease] = await w.leases();
    expect(lease).toMatchObject({ offerId, status: 'fetching' });
    expect(Date.parse(lease.endsAt)).toBe(T0 + 30 * 24 * HOUR);
  });

  it('keeps what each pass reads from the host, so the offer page can say what the seedbox is doing', async () => {
    const w = world();
    const offerId = await request(w);
    await w.pay(offerId);

    // The pass that places it reads the host once the torrent is sent: downloading, never "missing".
    await w.seeder.tick();
    const [lease] = await w.leases();
    expect((await w.held(lease.id))?.seen).toMatchObject({ status: 'downloading', peers: 3, uploadedBytes: null, at: new Date().toISOString() });

    // Each later pass replaces the reading with its own, under its own time.
    vi.setSystemTime(Date.now() + 5 * 60_000);
    await w.seeder.tick();
    expect((await w.held(lease.id))?.seen).toMatchObject({ status: 'downloading', at: new Date().toISOString() });

    // Finished and seeding: state, peers and what the daemon says it has uploaded.
    w.alpha.finish(HASH, 'dataset', 2 * GIB);
    w.alpha.uploaded = 4096;
    vi.setSystemTime(Date.now() + 5 * 60_000);
    await w.seeder.tick();
    const seeding = (await w.held(lease.id))?.seen;
    expect(seeding).toMatchObject({ status: 'seeding', peers: 2, progress: 100, uploadedBytes: 4096, at: new Date().toISOString() });

    // The host stops answering: the last reading and its time stay, which is how the page shows a quiet host.
    w.alpha.up = false;
    vi.setSystemTime(Date.now() + 5 * 60_000);
    await w.seeder.tick();
    expect((await w.held(lease.id))?.seen).toEqual(seeding);

    // Back up, but the torrent is gone from it: that is kept too.
    w.alpha.up = true;
    w.alpha.seeds.delete(HASH);
    vi.setSystemTime(Date.now() + 5 * 60_000);
    await w.seeder.tick();
    expect((await w.held(lease.id))?.seen).toMatchObject({ status: 'missing', peers: 0, at: new Date().toISOString() });
  });

  it('still waits out the window for a claim that is only the requester\'s word, when the house is told to take those', async () => {
    const w = world();
    w.env.OPENSWARM_HOUSE_BASES = 'own,open-license,public-domain';
    const offerId = await request(w, { basis: 'own', license: undefined });
    await w.pay(offerId);
    expect(await w.seeder.tick()).toMatchObject({ honoured: 0, leasesTaken: 0, placed: 0 });
    at(25);
    expect(await w.seeder.tick()).toMatchObject({ honoured: 1, leasesTaken: 1, placed: 1 });
  });
});

describe('choosing a host', () => {
  it('rotates through the live hosts, one new torrent each, and a host that is down misses its turn', async () => {
    vi.stubEnv('OPENSWARM_OPEN_CLAIM_HOURS', '');
    const w = world();
    let hour = 0;
    const hostOf = async (letter: string): Promise<unknown> => {
      const hash = letter.repeat(40);
      const offerId = await request(w, { magnet: `magnet:?xt=urn:btih:${hash}&dn=${letter}&tr=udp%3A%2F%2Ftracker.test%3A1337` });
      await w.pay(offerId);
      // An hour apart, each in a pass of its own: the turn is read back from the table.
      at((hour += 1));
      expect(await w.seeder.tick()).toMatchObject({ leasesTaken: 1, placed: 1 });
      return w.db.rows('openswarm_house_leases').find((row) => row.infohash === hash)?.host_id;
    };

    // Nothing placed yet: the first host in the order, then they take turns.
    expect(await hostOf('1')).toBe('host-alpha');
    expect(await hostOf('2')).toBe('host-beta');
    expect(await hostOf('3')).toBe('host-alpha');

    // It is beta's turn and beta is down: the turn passes on, and comes back to beta after.
    w.beta.up = false;
    expect(await hostOf('4')).toBe('host-alpha');
    w.beta.up = true;
    expect(await hostOf('5')).toBe('host-beta');
    expect(await hostOf('6')).toBe('host-alpha');
  });

  it('only gives a new torrent to a host with the room for it, and takes no lease when none has', async () => {
    vi.stubEnv('OPENSWARM_OPEN_CLAIM_HOURS', '');
    const w = world();
    // alpha's row says 10 GB may still be filled, beta's 700: 300 GiB (322 GB) fits beta twice.
    w.pool.hosts = w.pool.hosts.map((host) => ({ ...host, freeGb: host.id === 'host-alpha' ? 10 : 700 }));
    let hour = 0;
    const post = async (letter: string, sizeBytes: number) => {
      const hash = letter.repeat(40);
      const offerId = await request(w, { sizeBytes, magnet: `magnet:?xt=urn:btih:${hash}&dn=${letter}&tr=udp%3A%2F%2Ftracker.test%3A1337` });
      await w.pay(offerId);
      at((hour += 1));
      const summary = await w.seeder.tick();
      return { summary, host: w.db.rows('openswarm_house_leases').find((row) => row.infohash === hash)?.host_id };
    };

    // Nothing placed yet, so it is alpha's turn, and alpha has no room for it.
    expect((await post('1', 300 * GIB)).host).toBe('host-beta');
    // alpha's turn again, still no room; beta has 378 GB left, the copy still arriving counted at its declared size.
    expect((await post('2', 300 * GIB)).host).toBe('host-beta');
    // A third would need 322 GB of beta's last 56. Nobody takes the lease: it stays on the market.
    const third = await post('3', 300 * GIB);
    expect(third.host).toBeUndefined();
    expect(third.summary).toMatchObject({ leasesTaken: 0, placed: 0, leftForOthers: 1 });
    expect(await w.leases()).toHaveLength(2);
    // A small one still fits alpha, and it is alpha's turn.
    expect((await post('4', 2 * GIB)).host).toBe('host-alpha');
  });

  it('does not judge a host whose row states no free space', async () => {
    vi.stubEnv('OPENSWARM_OPEN_CLAIM_HOURS', '');
    const w = world();
    w.pool.hosts = w.pool.hosts.map((host) => ({ ...host, freeGb: null }));
    const offerId = await request(w, { sizeBytes: 400 * GIB });
    await w.pay(offerId);
    at(1);
    expect(await w.seeder.tick()).toMatchObject({ leasesTaken: 1, placed: 1 });
  });

  it('takes a request at the default maximum of 500, and leaves one over it', async () => {
    vi.stubEnv('OPENSWARM_OPEN_CLAIM_HOURS', '');
    const w = world();
    w.pool.hosts = w.pool.hosts.map((host) => ({ ...host, freeGb: 3000 }));
    await w.pay(await request(w, { sizeBytes: 500 * GIB }));
    at(1);
    expect(await w.seeder.tick()).toMatchObject({ leasesTaken: 1, placed: 1, leftForOthers: 0 });
    await w.pay(await request(w, { sizeBytes: 501 * GIB, magnet: `magnet:?xt=urn:btih:${OTHER_HASH}&dn=big&tr=udp%3A%2F%2Ftracker.test%3A1337` }));
    at(2);
    expect(await w.seeder.tick()).toMatchObject({ leasesTaken: 0, leftForOthers: 1 });
  });

  it('gives two new torrents taken in one pass to two different hosts', async () => {
    const w = world();
    for (const letter of ['1', '2']) {
      const offerId = await request(w, { magnet: `magnet:?xt=urn:btih:${letter.repeat(40)}&dn=${letter}&tr=udp%3A%2F%2Ftracker.test%3A1337` });
      await w.pay(offerId);
    }
    at(25);
    expect(await w.seeder.tick()).toMatchObject({ leasesTaken: 2, placed: 2 });
    expect(w.db.rows('openswarm_house_leases').map((row) => row.host_id).sort()).toEqual(['host-alpha', 'host-beta']);
  });

  it('never chooses a host that is down', async () => {
    const w = world();
    const offerId = await request(w);
    await w.pay(offerId);
    at(25);
    // It is the first host's turn; it is down, so the turn passes to the next.
    w.alpha.up = false;
    const tick = await w.seeder.tick();
    expect(tick).toMatchObject({ liveHosts: 1, leasesTaken: 1, placed: 1 });
    expect(w.alpha.adds).toHaveLength(0);
    expect(w.beta.adds).toHaveLength(1);
  });

  it('takes no lease while no host answers, and takes it when one comes back', async () => {
    const w = world();
    const offerId = await request(w);
    await w.pay(offerId);
    at(25);
    w.alpha.up = false;
    w.beta.up = false;
    expect(await w.seeder.tick()).toMatchObject({ liveHosts: 0, leasesTaken: 0, placed: 0 });
    expect((await hub.getOffer(offerId))?.status).toBe('pending');

    w.alpha.up = true;
    expect(await w.seeder.tick()).toMatchObject({ liveHosts: 1, leasesTaken: 1, placed: 1 });
  });

  it('puts a second lease for the same infohash on the host that already holds it', async () => {
    const w = world();
    // Two offers on one claim: the member asks again for the same torrent.
    const long = await request(w);
    const short = await request(w, { days: 3 });
    await w.pay(long);
    await w.pay(short);
    at(25);
    // One turn only. If the second lease took the next turn it would land on beta.
    const tick = await w.seeder.tick();
    expect(tick).toMatchObject({ leasesTaken: 2, placed: 2 });
    const rows = w.db.rows('openswarm_house_leases');
    expect(rows.map((row) => row.host_id)).toEqual(['host-alpha', 'host-alpha']);
    expect(w.beta.adds).toHaveLength(0);

    // The second add found the torrent already there, so its limit was set by
    // control instead, to the longest any lease on the copy needs.
    const longest = Math.max(...rows.map((row) => Number(row.seed_time_seconds)));
    expect(w.alpha.controls).toEqual([
      { id: HASH, action: 'seed-time', seedTime: longest },
      { id: HASH, action: 'start-seed' },
    ]);

    // The short offer runs out first. Its lease is let go, but the copy stays
    // for the lease that still needs it.
    w.alpha.finish(HASH, 'dataset', 2 * GIB);
    at(24 + 3 * 24 + 0.5);
    const later = await w.seeder.tick();
    expect(later).toMatchObject({ settled: 1, released: 1, deleted: 0 });
    expect(w.alpha.has(HASH)).toBe(true);
    expect(w.alpha.controls.some((control) => control.action === 'delete')).toBe(false);
    expect(w.db.rows('openswarm_house_leases').find((row) => row.status === 'released')?.release_reason).toBe(
      'the lease ended; the copy stays for another lease'
    );
  });

  it("reuses a renter's copy, restarts its seeding, and leaves it for the renter afterwards", async () => {
    const w = world();
    // A renter has had this torrent on beta for weeks. Under the daemon's two
    // hour default it stopped seeding long ago.
    await w.pool.upsertTorrent({ userId: 'renter-1', hostId: 'host-beta', infohash: HASH, label: null });
    w.beta.seeds.set(HASH, { name: 'dataset', status: 'paused', completedAt: T0 - 10 * 24 * HOUR });
    w.beta.disk.set('dataset', 2 * GIB);

    const offerId = await request(w, { days: 2 });
    await w.pay(offerId);
    at(25);
    // It is alpha's turn, but the copy on beta comes first.
    const tick = await w.seeder.tick();
    expect(tick).toMatchObject({ leasesTaken: 1, placed: 1, proofs: { passed: 1, failed: 0, waiting: 0 } });
    expect(w.alpha.adds).toHaveLength(0);
    expect(w.beta.controls.map((control) => control.action)).toEqual(['seed-time', 'start-seed']);
    expect(w.beta.seeds.get(HASH)?.status).toBe('seeding');

    // The lease ends; the renter still has the torrent, so it is not deleted,
    // and its seed limit goes back to the daemon's own.
    at(24 + 2 * 24 + 0.5);
    const done = await w.seeder.tick();
    expect(done).toMatchObject({ released: 1, deleted: 0 });
    expect(w.beta.has(HASH)).toBe(true);
    expect(w.beta.controls.at(-1)).toEqual({ id: HASH, action: 'seed-time', seedTime: '' });
    expect(w.beta.seeds.get(HASH)?.seedTimeMs).toBeUndefined();
  });
});

describe('verifying a period', () => {
  /** A lease on alpha, taken at hour 25, with the download finished. */
  async function seeded(overrides: Record<string, unknown> = {}, bytes: number | Record<string, number> = 2 * GIB) {
    const w = world();
    const offerId = await request(w, overrides);
    await w.pay(offerId);
    at(25);
    await w.seeder.tick();
    w.alpha.finish(HASH, 'dataset', bytes);
    return { w, offerId };
  }

  it('does not count a download in progress against a new lease, until the fetch grace runs out', async () => {
    const w = world();
    const offerId = await request(w);
    await w.pay(offerId);
    at(25);
    await w.seeder.tick();

    // Still downloading three periods later: waiting, not failing.
    at(25 + 18.5);
    expect((await w.seeder.tick()).proofs).toEqual({ passed: 0, failed: 0, waiting: 1 });
    expect((await w.leases())[0]).toMatchObject({ status: 'fetching', periodsFailed: 0 });

    // Past the grace the hub itself writes into a lease, it is a failure.
    at(25 + FETCH_GRACE_HOURS + 0.5);
    expect((await w.seeder.tick()).proofs).toEqual({ passed: 0, failed: 1, waiting: 0 });
    expect(w.db.rows('openswarm_proofs').at(-1)?.detail).toBe('still downloading after the 24 hour fetch grace (10 percent)');
  });

  it('fails a torrent that is larger than the offer said, and ends the lease on the second period', async () => {
    // The member declared 2 GiB; the host finished with 3.
    const { w } = await seeded({}, { 'a.bin': 2 * GIB, 'more/b.bin': GIB });
    at(26);
    expect((await w.seeder.tick()).proofs).toEqual({ passed: 0, failed: 1, waiting: 0 });
    const detail = String(w.db.rows('openswarm_proofs').at(-1)?.detail);
    expect(detail).toBe(
      `the host holds ${3 * GIB} bytes but the offer declared ${2 * GIB}: more than 5 percent over what was paid for`
    );
    expect((await w.leases())[0]).toMatchObject({ status: 'lapsed', earnedUsd: '0.000000' });

    at(32);
    expect(await w.seeder.tick()).toMatchObject({ proofs: { passed: 0, failed: 1, waiting: 0 }, deleted: 1 });
    expect((await w.leases())[0].status).toBe('ended');
    expect(w.alpha.has(HASH)).toBe(false);
  });

  it('allows up to 5 percent over, which is rounding and padding, not a lie', async () => {
    const { w } = await seeded({}, Math.floor(2 * GIB * 1.05));
    at(26);
    expect((await w.seeder.tick()).proofs.passed).toBe(1);
  });

  it('stops a download as soon as it is over the declared size, before it can fill the disk', async () => {
    const w = world();
    const offerId = await request(w);
    await w.pay(offerId);
    at(25);
    await w.seeder.tick();
    // Metadata arrived: the torrent has a name, and already more on disk than was declared.
    const download = w.alpha.downloads.get(HASH);
    if (download) download.name = 'dataset';
    w.alpha.disk.set('dataset', 5 * GIB);

    at(25.25);
    expect((await w.seeder.tick()).proofs).toEqual({ passed: 0, failed: 1, waiting: 0 });
    expect(w.alpha.controls).toEqual([{ id: HASH, action: 'pause' }]);
    expect(String(w.db.rows('openswarm_proofs').at(-1)?.detail)).toContain('the download was stopped');
    expect(offerId).toBeTruthy();
  });

  it('starts a torrent again when its host stopped seeding it, and gives no verdict until it has looked again', async () => {
    const { w } = await seeded();
    w.alpha.daemonLimit(HASH);
    at(26);
    // Started again in this pass; the verdict waits rather than failing a torrent
    // that was only stopped by the daemon's own limit.
    expect(await w.seeder.tick()).toMatchObject({ rearmed: 1, proofs: { passed: 0, failed: 0, waiting: 1 } });
    expect(w.alpha.seeds.get(HASH)?.status).toBe('seeding');
    // The next pass, minutes later and still in the same period, sees it seeding.
    at(26.1);
    expect(await w.seeder.tick()).toMatchObject({ rearmed: 0, proofs: { passed: 1, failed: 0, waiting: 0 } });
    expect((await w.leases())[0].status).toBe('proven');
  });

  it('fails the period when a stopped torrent will not start again', async () => {
    const { w } = await seeded();
    w.alpha.stuck = true;
    w.alpha.daemonLimit(HASH);
    // Early in the period: asked to start, undecided.
    at(26);
    expect((await w.seeder.tick()).proofs).toEqual({ passed: 0, failed: 0, waiting: 1 });
    // Half the period gone and still not seeding: that is a failed period.
    at(28.5);
    expect((await w.seeder.tick()).proofs).toEqual({ passed: 0, failed: 1, waiting: 0 });
    expect(String(w.db.rows('openswarm_proofs').at(-1)?.detail)).toMatch(/had stopped seeding them \(paused\)/);
  });

  /**
   * What our hosts ran until 2026-12-29 (@profullstack/torlink 1.5.1): no seed
   * limit per torrent, two hours for the whole daemon, counted from when the
   * download finished. `start-seed` on a torrent past those two hours seeds
   * until the daemon's next sweep and no longer, so nothing this module can send
   * keeps a lease seeding there. This test used to say the opposite, against a
   * fake whose `start-seed` stuck, and it passed while the first paid lease
   * seeded for twenty seconds of every five minutes.
   */
  it('cannot keep a lease seeding on a daemon with no per-torrent limit, and fails the period rather than pass it', async () => {
    const w = world();
    for (const host of [w.alpha, w.beta]) {
      host.legacy = true;
      host.daemonSeedTimeMs = 2 * HOUR;
    }
    const offerId = await request(w);
    await w.pay(offerId);
    at(25);
    expect(await w.seeder.tick()).toMatchObject({ leasesTaken: 1, placed: 1 });
    const holder = w.alpha.has(HASH) ? w.alpha : w.beta;
    holder.finish(HASH, 'dataset', 2 * GIB);

    // Inside the daemon's two hours it seeds, and the first period passes.
    at(26);
    expect(await w.seeder.tick()).toMatchObject({ rearmed: 0, proofs: { passed: 1, failed: 0, waiting: 0 } });

    // Past them, every pass starts it and the daemon has stopped it again by the next.
    let rearmed = 0;
    for (let pass = 0; pass < 40; pass += 1) {
      at(27.5 + (pass * 5) / 60);
      rearmed += (await w.seeder.tick()).rearmed;
    }
    expect(rearmed).toBe(40);
    holder.reap();
    expect(holder.seeds.get(HASH)?.status).toBe('paused');

    // The next period is not passed on that: undecided at first, then failed.
    at(31.5);
    expect((await w.seeder.tick()).proofs).toEqual({ passed: 0, failed: 0, waiting: 1 });
    at(34.5);
    expect((await w.seeder.tick()).proofs).toEqual({ passed: 0, failed: 1, waiting: 0 });
  });

  it("keeps a lease seeding past the daemon's own two hour limit, because the torrent carries its own", async () => {
    const w = world();
    for (const host of [w.alpha, w.beta]) host.daemonSeedTimeMs = 2 * HOUR;
    const offerId = await request(w);
    await w.pay(offerId);
    at(25);
    expect(await w.seeder.tick()).toMatchObject({ leasesTaken: 1, placed: 1 });
    const holder = w.alpha.has(HASH) ? w.alpha : w.beta;
    holder.finish(HASH, 'dataset', 2 * GIB);

    // Three days of passes: never stopped, never started again, every period passed.
    let failed = 0;
    let rearmed = 0;
    for (let hour = 25.5; hour < 25 + 72; hour += 0.5) {
      at(hour);
      const pass = await w.seeder.tick();
      failed += pass.proofs.failed;
      rearmed += pass.rearmed;
      holder.reap();
      expect(holder.seeds.get(HASH)?.status).toBe('seeding');
    }
    expect(failed).toBe(0);
    expect(rearmed).toBe(0);
    const [lease] = await w.leases();
    expect(lease.status).toBe('proven');
    expect(lease.periodsFailed).toBe(0);
    expect(lease.periodsProven).toBeGreaterThanOrEqual(11);
  });

  it('puts back a seed limit the torrent lost between verdicts, on the next pass and before starting it again', async () => {
    const { w } = await seeded();
    w.alpha.daemonSeedTimeMs = 2 * HOUR;
    at(26);
    expect((await w.seeder.tick()).proofs.passed).toBe(1);

    // Hours later and still in the same period, the same torrent is added to the
    // host again without a limit (a renter, a hand on the box). torlink replaces
    // its entry, the daemon's own two hours are long gone, and it is stopped.
    at(29);
    const seed = w.alpha.seeds.get(HASH);
    if (seed) delete seed.seedTimeMs;
    w.alpha.controls.length = 0;
    // No verdict is due, and the limit is still put back: first, so that the
    // restart is not undone by the daemon's next sweep.
    expect(await w.seeder.tick()).toMatchObject({ rearmed: 1, proofs: { passed: 0, failed: 0, waiting: 0 } });
    expect(w.alpha.controls.map((control) => control.action)).toEqual(['seed-time', 'start-seed']);

    at(29 + 5 / 60);
    expect(await w.seeder.tick()).toMatchObject({ rearmed: 0 });
    w.alpha.reap();
    expect(w.alpha.seeds.get(HASH)?.status).toBe('seeding');
  });

  it('extends a seed limit that would fall short of the lease', async () => {
    const { w } = await seeded();
    const [lease] = await w.leases();
    // Somebody shortened the limit to two hours from completion.
    const seed = w.alpha.seeds.get(HASH);
    if (seed) seed.seedTimeMs = 2 * HOUR;
    at(26);
    expect((await w.seeder.tick()).proofs.passed).toBe(1);
    const after = w.alpha.seeds.get(HASH);
    expect((after?.completedAt ?? 0) + (after?.seedTimeMs ?? 0)).toBeGreaterThanOrEqual(Date.parse(lease.endsAt) + SEED_MARGIN_HOURS * HOUR);
  });

  it('does not pass a host it cannot reach: it asks again, then fails the period', async () => {
    const { w } = await seeded();
    w.alpha.up = false;

    // Early in the period: undecided. Nothing is reported either way.
    at(26);
    expect((await w.seeder.tick()).proofs).toEqual({ passed: 0, failed: 0, waiting: 1 });
    expect(w.db.rows('openswarm_proofs')).toHaveLength(0);

    // Still unreachable past the half of the period: that is a failure.
    at(29);
    expect((await w.seeder.tick()).proofs).toEqual({ passed: 0, failed: 1, waiting: 0 });
    expect(w.db.rows('openswarm_proofs').at(-1)).toMatchObject({ passed: false, detail: 'the host did not answer in the first half of the period' });
    expect((await w.leases())[0].earnedUsd).toBe('0.000000');
  });

  it('keeps a torrent it could not delete, and deletes it when the host is back', async () => {
    const { w } = await seeded({ days: 1 });
    at(48.5);
    w.alpha.up = false;
    expect(await w.seeder.tick()).toMatchObject({ settled: 1, released: 0, deleted: 0, deletesPending: 1 });
    expect(w.db.rows('openswarm_house_leases')[0].status).toBe('held');

    w.alpha.up = true;
    expect(await w.seeder.tick()).toMatchObject({ released: 1, deleted: 1, deletesPending: 0 });
    expect(w.alpha.has(HASH)).toBe(false);
  });
});

describe('running it', () => {
  it('shares one pass between two calls at once, so a lease is taken once', async () => {
    const w = world();
    const offerId = await request(w);
    await w.pay(offerId);
    at(25);
    const [one, two] = await Promise.all([w.seeder.tick(), w.seeder.tick()]);
    expect(one).toBe(two);
    expect(await w.leases()).toHaveLength(1);
    expect(w.alpha.adds).toHaveLength(1);
  });

  it('asks each host once per pass, however many leases it holds', async () => {
    const w = world();
    const first = await request(w);
    const second = await request(w, { days: 3 });
    await w.pay(first);
    await w.pay(second);
    at(25);
    await w.seeder.tick();
    w.alpha.finish(HASH, 'dataset', 2 * GIB);

    at(26);
    w.alpha.hits = [];
    expect((await w.seeder.tick()).proofs.passed).toBe(2);
    expect(w.alpha.hits.filter((path) => path === '/downloads')).toHaveLength(1);
    expect(w.alpha.hits.filter((path) => path === '/health')).toHaveLength(1);
  });

  it('keeps going past one bad offer', async () => {
    const w = world();
    const good = await request(w);
    await w.pay(good);
    const bad = await request(w, { magnet: `magnet:?xt=urn:btih:${OTHER_HASH}` });
    await w.pay(bad);
    at(25);
    // A stranger takes the second offer's only slot just after the market was read.
    w.houseHub.listMarket = async (filter) => {
      const rows = await hub.listMarket(filter);
      w.db.rows('openswarm_leases').push({
        id: 'sha256:stranger',
        offer_id: bad,
        seeder_key: `ed25519:${'c'.repeat(64)}`,
        slot: 1,
        status: 'proven',
        created_at: new Date().toISOString(),
      });
      return rows;
    };
    const tick = await w.seeder.tick();
    expect(tick.leasesTaken).toBe(1);
    expect(tick.placed).toBe(1);
    expect(tick.errors).toEqual([`offer ${bad}: that offer has no free slot`]);
  });
});

/** `world().request` with the world passed in, so the tests above read in one line. */
function request(w: ReturnType<typeof world>, overrides: Record<string, unknown> = {}): Promise<string> {
  return w.request(overrides);
}
