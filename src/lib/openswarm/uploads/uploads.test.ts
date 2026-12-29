/**
 * Uploading a request's files, driven end to end against fakes.
 *
 * The torrent is made the way the browser makes it (src/lib/torrent-create),
 * the request is posted and paid the way the site does it, the hub's real
 * functions run against an in-memory database, and the real TorlinkClient talks
 * to fake hosts that keep torlink's upload rules (testing/fake-torlink.ts). So
 * what is checked is the whole path a member's files take, and that the house
 * seeder then puts the lease on the box that has them.
 *
 * No test opens a socket or reads the real environment.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ db: null as unknown }));
vi.mock('@/lib/supabase', () => ({ createServerClient: () => state.db }));
vi.mock('@/lib/coinpayportal/client', () => ({ getCoinPayPortalClient: () => ({}) }));

import { connectHost } from '@/lib/seedbox/rental/hosts';
import { MemoryRentalRepo } from '@/lib/seedbox/rental/memory-repo';
import { TorlinkClient } from '@/lib/seedbox/rental/torlink';
import { createTorrent, toBase64, type CreatedTorrent } from '@/lib/torrent-create/create';
import type { RequesterKey } from '../account-key';
import { handleOfferWebhook, postHire } from '../hire';
import { supabaseHouseRepo } from '../house/repository';
import { SEED_MARGIN_HOURS, createHouseSeeder } from '../house/seeder';
import * as hub from '../service';
import { HubError } from '../service';
import { generatePrivateKey, publicKeyOf, signRecord } from '../signing';
import { FakeHost, hostRow, poolFetch } from '../testing/fake-torlink';
import { MemoryDb } from '../testing/memory-db';
import { supabaseUploadRepo } from './repository';
import { CHUNK_BYTES, MAX_CHUNK_BYTES, createUploadService } from './service';

const OWNER = '11111111-1111-4111-8111-111111111111';
const STRANGER = '22222222-2222-4222-8222-222222222222';
const MIB = 1024 * 1024;
const HOUR = 3_600_000;
const T0 = Date.parse('2026-12-29T00:00:00.000Z');

const bytes = (length: number): ArrayBuffer => new ArrayBuffer(length);

/** A two-file torrent of 3 MiB, made as the browser makes it. */
async function album(): Promise<CreatedTorrent> {
  return createTorrent(
    [
      { path: ['one.bin'], file: new Blob([new Uint8Array(2 * MIB).fill(1)]) },
      { path: ['sub', 'two.bin'], file: new Blob([new Uint8Array(MIB).fill(2)]) },
    ],
    { name: 'album', trackers: ['http://tracker.test/announce'] }
  );
}

async function world() {
  const db = new MemoryDb();
  state.db = db;
  const alpha = new FakeHost('alpha');
  const beta = new FakeHost('beta');
  const rows = [hostRow(alpha), hostRow(beta)];
  const pool = new MemoryRentalRepo();
  pool.hosts = rows.map((row) => row.host);
  const housePrivate = generatePrivateKey();
  const env: Record<string, string | undefined> = { ...rows[0].env, ...rows[1].env, OPENSWARM_HOUSE_SEEDER_KEY: housePrivate };
  const read = (name: string): string | undefined => env[name];
  const fetchImpl = poolFetch([alpha, beta]);
  const torlink = (host: (typeof rows)[number]['host']) => {
    const conn = connectHost(host, read);
    return conn ? new TorlinkClient(conn, fetchImpl) : null;
  };
  const isUp = async (host: (typeof rows)[number]['host']): Promise<boolean> => {
    const conn = connectHost(host, read);
    if (!conn) return false;
    try {
      return (await fetchImpl(`${conn.http.baseUrl}/health`)).ok;
    } catch {
      return false;
    }
  };

  const memberPrivate = generatePrivateKey();
  const member: RequesterKey = { publicKey: publicKeyOf(memberPrivate), sign: (record) => signRecord(record, memberPrivate) };
  const keys = new Map([[OWNER, member.publicKey]]);
  const indexed: { torrentBase64: string; accountId: string | null }[] = [];

  const service = createUploadService({
    hub: { getOffer: hub.getOffer, getAttestation: hub.getAttestation },
    publicKeyOf: async (accountId) => keys.get(accountId) ?? null,
    repo: supabaseUploadRepo,
    house: supabaseHouseRepo,
    pool,
    torlink,
    isUp,
    now: () => new Date(),
    env: read,
    indexSeeded: async (input) => {
      indexed.push(input);
    },
  });

  const seeder = createHouseSeeder({
    hub,
    pool,
    repo: supabaseHouseRepo,
    uploads: supabaseUploadRepo,
    torlink,
    isUp,
    now: () => new Date(),
    env: read,
    log: () => undefined,
  });

  let payments = 0;
  const deps = {
    env: read,
    keyFor: async () => member,
    createPayment: async () => {
      payments += 1;
      return { payment: { id: `pay-${payments}` }, paymentUrl: `https://coinpayportal.com/pay/pay-${payments}` };
    },
  };

  /** Post a request the way the form does: from a .torrent, or from a magnet when `torrent` is null. */
  async function request(torrent: CreatedTorrent | null, overrides: Record<string, unknown> = {}): Promise<string> {
    const posted = await postHire(
      OWNER,
      {
        ...(torrent ? { torrent: toBase64(torrent.torrent) } : {}),
        description: 'My own recordings',
        basis: 'open-license',
        license: 'CC-BY-4.0',
        days: 30,
        consent: true,
        ...overrides,
      },
      deps
    );
    return posted.offerId;
  }

  async function pay(offerId: string): Promise<void> {
    const paymentId = (await hub.offerPaymentId(offerId)) as string;
    expect((await handleOfferWebhook({ type: 'payment.confirmed', paymentId, metadata: { offerId } })).action).toBe('paid');
  }

  /** Send every file whole, as the page would in chunks. */
  async function sendAll(offerId: string): Promise<void> {
    const view = await service.view(OWNER, offerId);
    for (const file of view.files) {
      for (let at = file.have; at < file.length; ) {
        const sent = await service.putChunk(OWNER, offerId, file.index, at, bytes(Math.min(CHUNK_BYTES, file.length - at)));
        if (!sent.ok) throw new Error(sent.error);
        at = sent.have;
      }
    }
  }

  const houseKey = publicKeyOf(housePrivate);
  return { alpha, beta, pool, env, service, seeder, request, pay, sendAll, houseKey, indexed };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe('who may upload, and when', () => {
  it('keeps the .torrent a request is posted with, and takes nothing before it is paid', async () => {
    const w = await world();
    const torrent = await album();
    const offerId = await w.request(torrent);

    const row = await supabaseUploadRepo.get(offerId);
    expect(row?.infohash).toBe(torrent.infoHash);
    expect(Buffer.from(row?.torrentBase64 ?? '', 'base64').equals(Buffer.from(torrent.torrent))).toBe(true);

    const view = await w.service.view(OWNER, offerId);
    expect(view.blocked?.code).toBe('unpaid');
    expect(view.magnet).toContain(`xt=urn:btih:${torrent.infoHash}`);
    expect(view.magnet).toContain('dn=album');
    await expect(w.service.putChunk(OWNER, offerId, 0, 0, bytes(10))).rejects.toMatchObject({ status: 409 });
    // Not a byte, and not even a registration, reached a host.
    expect([...w.alpha.uploads.keys(), ...w.beta.uploads.keys()]).toEqual([]);
  });

  it('answers anyone but the owner exactly like a missing offer', async () => {
    const w = await world();
    const offerId = await w.request(await album());
    await w.pay(offerId);
    for (const attempt of [
      () => w.service.view(STRANGER, offerId),
      () => w.service.putChunk(STRANGER, offerId, 0, 0, bytes(10)),
      () => w.service.finish(STRANGER, offerId),
      () => w.service.registerTorrent(STRANGER, offerId, 'ZA=='),
      () => w.service.view(OWNER, 'sha256:nothing'),
    ]) {
      const error = await attempt().then(
        () => null,
        (thrown: unknown) => thrown
      );
      expect(error).toBeInstanceOf(HubError);
      expect((error as HubError).status).toBe(404);
      expect((error as HubError).message).toBe('no such offer');
    }
  });

  it('takes nothing for a request that has ended', async () => {
    const w = await world();
    const offerId = await w.request(await album());
    await w.pay(offerId);
    vi.setSystemTime(T0 + 31 * 24 * HOUR);
    expect((await w.service.view(OWNER, offerId)).blocked?.code).toBe('ended');
    await expect(w.service.putChunk(OWNER, offerId, 0, 0, bytes(10))).rejects.toMatchObject({ status: 409 });
  });
});

describe('an upload from the first byte to seeding', () => {
  it('registers on one host, takes the files in chunks, and seeds with a limit that covers the term', async () => {
    const w = await world();
    const torrent = await album();
    const offerId = await w.request(torrent);
    await w.pay(offerId);

    const opened = await w.service.view(OWNER, offerId);
    expect(opened.blocked).toBeNull();
    expect(opened.state).toBe('open');
    expect(opened.where).toBe('Test');
    expect(opened.files).toEqual([
      { index: 0, path: 'album/one.bin', length: 2 * MIB, have: 0 },
      { index: 1, path: 'album/sub/two.bin', length: MIB, have: 0 },
    ]);
    // One host, and it stays that host.
    expect(w.alpha.uploads.has(torrent.infoHash)).toBe(true);
    expect(w.beta.uploads.has(torrent.infoHash)).toBe(false);

    expect(await w.service.putChunk(OWNER, offerId, 0, 0, bytes(MIB))).toEqual({ ok: true, have: MIB });
    // Not finished: one file is short, the other untouched.
    await expect(w.service.finish(OWNER, offerId)).rejects.toMatchObject({ status: 409 });

    await w.sendAll(offerId);
    const done = await w.service.finish(OWNER, offerId);
    expect(done.state).toBe('seeding');
    expect(w.alpha.seeds.get(torrent.infoHash)?.status).toBe('seeding');
    expect(w.alpha.disk.get('album')).toEqual({ 'one.bin': 2 * MIB, 'sub/two.bin': MIB });
    // Thirty days and the margin, in seconds: not the daemon's two hours.
    expect(w.alpha.finishes).toEqual([{ hash: torrent.infoHash, seedTime: (30 * 24 + SEED_MARGIN_HOURS) * 3600 }]);
    expect((await supabaseUploadRepo.get(offerId))?.finishedAt).toBe(new Date(T0).toISOString());

    // It is in the index as seeded here, with the .torrent it was posted with.
    expect(w.indexed).toEqual([{ torrentBase64: toBase64(torrent.torrent), accountId: OWNER }]);

    // Asking again changes nothing, and it takes no more bytes.
    expect((await w.service.finish(OWNER, offerId)).state).toBe('seeding');
    expect(w.alpha.finishes).toHaveLength(1);
    expect(w.indexed).toHaveLength(1);
    await expect(w.service.putChunk(OWNER, offerId, 0, 0, bytes(10))).rejects.toMatchObject({ status: 409 });
  });

  it('tells a browser that lost its place how much the seedbox holds', async () => {
    const w = await world();
    const offerId = await w.request(await album());
    await w.pay(offerId);
    await w.service.putChunk(OWNER, offerId, 0, 0, bytes(1000));

    // A gap: the answer says where to carry on from.
    expect(await w.service.putChunk(OWNER, offerId, 0, 5000, bytes(10))).toMatchObject({ ok: false, status: 409, have: 1000 });
    // Past the end of the file.
    expect(await w.service.putChunk(OWNER, offerId, 1, 0, bytes(MIB + 1))).toMatchObject({ ok: false, status: 413 });
    // A file the torrent does not have.
    expect(await w.service.putChunk(OWNER, offerId, 7, 0, bytes(10))).toMatchObject({ ok: false, status: 404 });
    // Sending the same bytes again is harmless.
    expect(await w.service.putChunk(OWNER, offerId, 0, 0, bytes(1000))).toEqual({ ok: true, have: 1000 });
    // And what it holds is what the next look says.
    expect((await w.service.view(OWNER, offerId)).files[0]?.have).toBe(1000);
  });

  it('refuses a chunk that is empty, oversized or misaddressed before asking any host', async () => {
    const w = await world();
    const offerId = await w.request(await album());
    await w.pay(offerId);
    await expect(w.service.putChunk(OWNER, offerId, 0, 0, bytes(0))).rejects.toMatchObject({ status: 400 });
    await expect(w.service.putChunk(OWNER, offerId, 0, 0, bytes(MAX_CHUNK_BYTES + 1))).rejects.toMatchObject({ status: 413 });
    await expect(w.service.putChunk(OWNER, offerId, -1, 0, bytes(1))).rejects.toMatchObject({ status: 404 });
    await expect(w.service.putChunk(OWNER, offerId, 0, 1.5, bytes(1))).rejects.toMatchObject({ status: 400 });
    expect(w.alpha.hits.filter((path) => path.startsWith('/upload'))).toEqual([]);
  });
});

describe('which host', () => {
  it('skips a host that is down, too old or full, and stays on the one that took it', async () => {
    const w = await world();
    const torrent = await album();
    const offerId = await w.request(torrent);
    await w.pay(offerId);

    w.alpha.noUploads = true; // a daemon from before the upload API
    expect((await w.service.view(OWNER, offerId)).where).toBe('Test');
    expect(w.beta.uploads.has(torrent.infoHash)).toBe(true);
    expect((await supabaseUploadRepo.get(offerId))?.hostId).toBe('host-beta');

    // alpha is fine again, and the upload does not move.
    w.alpha.noUploads = false;
    await w.service.putChunk(OWNER, offerId, 0, 0, bytes(100));
    expect(w.beta.uploads.get(torrent.infoHash)?.files[0]?.have).toBe(100);
    expect(w.alpha.uploads.has(torrent.infoHash)).toBe(false);

    // Its host going quiet is said, not papered over by starting again elsewhere.
    w.beta.up = false;
    const quiet = await w.service.view(OWNER, offerId);
    expect(quiet.blocked?.code).toBe('host-quiet');
    expect(w.alpha.uploads.has(torrent.infoHash)).toBe(false);
  });

  it('says so when no host can take it', async () => {
    const w = await world();
    const offerId = await w.request(await album());
    await w.pay(offerId);
    w.alpha.full = true;
    w.beta.up = false;
    const view = await w.service.view(OWNER, offerId);
    expect(view.blocked?.code).toBe('no-host');
    expect(view.blocked?.text).toContain('room');
    expect((await supabaseUploadRepo.get(offerId))?.hostId).toBeNull();
  });

  it('has the house put the lease on the box the files were sent to, out of its turn', async () => {
    const w = await world();
    const torrent = await album();
    const offerId = await w.request(torrent);
    await w.pay(offerId);

    // The round robin would start at alpha; the files go to beta because alpha cannot take them.
    w.alpha.noUploads = true;
    await w.sendAll(offerId);
    await w.service.finish(OWNER, offerId);
    w.alpha.noUploads = false;

    const pass = await w.seeder.tick();
    expect(pass.leasesTaken).toBe(1);
    expect(pass.placed).toBe(1);
    const lease = (await hub.listLeasesFor(w.houseKey))[0];
    expect((await supabaseHouseRepo.get(lease?.id ?? ''))?.hostId).toBe('host-beta');
    // alpha was never asked to fetch a torrent nobody else has.
    expect(w.alpha.adds).toEqual([]);
    expect(w.beta.seeds.get(torrent.infoHash)?.status).toBe('seeding');

    // And the first verdict, on that same pass, is a pass: it already holds and
    // seeds what was paid for, with no day of fetching in between.
    expect(pass.proofs).toEqual({ passed: 1, failed: 0, waiting: 0 });
  });

  it('sends the files to the host a lease is already on, and replaces the magnet that was waiting there', async () => {
    const w = await world();
    const torrent = await album();
    const offerId = await w.request(torrent);
    await w.pay(offerId);

    // The house gets there first: a bare magnet on alpha, waiting on a swarm of nobody.
    await w.seeder.tick();
    expect(w.alpha.downloads.get(torrent.infoHash)?.name).toBe('(unknown)');

    const view = await w.service.view(OWNER, offerId);
    expect(view.state).toBe('open');
    await w.sendAll(offerId);
    expect((await w.service.finish(OWNER, offerId)).state).toBe('seeding');
    expect(w.alpha.downloads.has(torrent.infoHash)).toBe(false);
    expect(w.alpha.seeds.get(torrent.infoHash)?.status).toBe('seeding');
    expect(w.beta.uploads.has(torrent.infoHash)).toBe(false);
    // It carries the lease's own seed limit.
    const lease = (await hub.listLeasesFor(w.houseKey))[0];
    const held = await supabaseHouseRepo.get(lease?.id ?? '');
    expect(w.alpha.finishes[0]?.seedTime).toBe(held?.seedTimeSeconds);
  });
});

describe('a request posted without its .torrent', () => {
  it('asks for it, and takes only the torrent the request names, no larger than was paid for', async () => {
    const w = await world();
    const torrent = await album();
    const offerId = await w.request(null, { magnet: torrent.magnet, sizeBytes: torrent.totalBytes });
    await w.pay(offerId);
    expect(await supabaseUploadRepo.get(offerId)).toBeNull();
    expect((await w.service.view(OWNER, offerId)).blocked?.code).toBe('no-torrent');

    const other = await createTorrent([{ path: ['x'], file: new Blob([new Uint8Array(MIB).fill(9)]) }], { name: 'x' });
    await expect(w.service.registerTorrent(OWNER, offerId, toBase64(other.torrent))).rejects.toThrow('different torrent');
    await expect(w.service.registerTorrent(OWNER, offerId, 'bm90IGEgdG9ycmVudA==')).rejects.toThrow('could not be read');
    await expect(w.service.registerTorrent(OWNER, offerId, '')).rejects.toBeInstanceOf(HubError);

    const view = await w.service.registerTorrent(OWNER, offerId, toBase64(torrent.torrent));
    expect(view.blocked).toBeNull();
    expect(view.state).toBe('open');
    expect(view.files).toHaveLength(2);
  });

  it('refuses a .torrent describing more than the request declared', async () => {
    const w = await world();
    const torrent = await album();
    const offerId = await w.request(null, { magnet: torrent.magnet, sizeBytes: 2 * MIB });
    await w.pay(offerId);
    await expect(w.service.registerTorrent(OWNER, offerId, toBase64(torrent.torrent))).rejects.toThrow('larger than what this request paid for');
  });
});

describe('cleaning up', () => {
  it('deletes what was uploaded and never finished when the lease ends', async () => {
    const w = await world();
    const torrent = await album();
    const offerId = await w.request(torrent);
    await w.pay(offerId);
    await w.seeder.tick();
    await w.service.putChunk(OWNER, offerId, 0, 0, bytes(1000));
    expect(w.alpha.uploads.has(torrent.infoHash)).toBe(true);

    // The term runs out with the upload half done.
    vi.setSystemTime(T0 + 31 * 24 * HOUR);
    await w.seeder.tick();
    expect(w.alpha.has(torrent.infoHash)).toBe(false);
    expect(w.alpha.uploads.has(torrent.infoHash)).toBe(false);
  });
});
