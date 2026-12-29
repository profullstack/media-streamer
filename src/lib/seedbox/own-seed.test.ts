/**
 * Seeding one's own files on one's own boxes, against fake hosts that keep
 * torlink's rules (src/lib/openswarm/testing/fake-torlink.ts) and the real
 * TorlinkClient. The torrent is made the way the browser makes it.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/supabase', () => ({ createServerClient: () => ({}), getServerClient: () => ({}) }));

import { ADD_TOKEN, FakeHost, poolFetch } from '@/lib/openswarm/testing/fake-torlink';
import { createTorrent, toBase64, type CreatedTorrent } from '@/lib/torrent-create/create';
import type { LoadedSeedbox } from './account-config';
import { CHUNK_BYTES, MAX_CHUNK_BYTES, OwnSeedError, createOwnSeedService, type SeedTarget } from './own-seed';
import { TorlinkClient } from './rental/torlink';

const MEMBER = '11111111-1111-4111-8111-111111111111';
const ADMIN = '22222222-2222-4222-8222-222222222222';
const BOX_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const BOX_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const POOL = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const MIB = 1024 * 1024;

const http = (fake: FakeHost) => ({
  baseUrl: `http://${fake.name}.test:9161`,
  token: ADD_TOKEN,
  addPath: '/add',
  auth: { kind: 'bearer' as const },
  magnetField: 'magnet',
});

const box = (id: string, name: string, fake: FakeHost | null): LoadedSeedbox => ({
  id,
  name,
  isDefault: false,
  config: { http: fake ? http(fake) : null, ssh: null, files: null },
});

async function song(): Promise<CreatedTorrent> {
  return createTorrent(
    [
      { path: ['01.flac'], file: new Blob([new Uint8Array(2 * MIB).fill(1)]) },
      { path: ['art', 'cover.jpg'], file: new Blob([new Uint8Array(MIB / 2).fill(2)]) },
    ],
    { name: 'my-album', trackers: ['http://tracker.test/announce'] }
  );
}

function world(options: { memberBoxes?: (LoadedSeedbox | null)[]; locked?: boolean } = {}) {
  const alpha = new FakeHost('alpha');
  const beta = new FakeHost('beta');
  const gamma = new FakeHost('gamma');
  // Every daemon stops a torrent two hours after it finishes, unless the torrent says otherwise.
  for (const host of [alpha, beta, gamma]) host.daemonSeedTimeMs = 2 * 3_600_000;
  const fetchImpl = poolFetch([alpha, beta, gamma]);
  const placed: { accountId: string; infohash: string; seedboxId: string; name: string | null }[] = [];
  const indexed: { torrentBase64: string; accountId: string | null }[] = [];
  const boxes = options.memberBoxes ?? [box(BOX_A, 'Home box', alpha), box(BOX_B, 'Rack box', beta)];
  const service = createOwnSeedService({
    loadSeedboxes: async () => {
      if (options.locked) throw new Error('vault locked');
      return boxes.filter((entry): entry is LoadedSeedbox => entry !== null);
    },
    isAdmin: async (accountId) => accountId === ADMIN,
    poolTargets: async (): Promise<SeedTarget[]> => [{ id: `pool-${POOL}`, label: 'Vienna, AT (vienna-1)', kind: 'pool', seedboxId: null, http: http(gamma) }],
    torlink: (target) => new TorlinkClient({ http: target.http, files: { baseUrl: target.http.baseUrl, auth: { kind: 'none' } } }, fetchImpl),
    locations: {
      put: async (location) => {
        placed.push(location);
      },
    },
    indexSeeded: async (input) => {
      indexed.push(input);
    },
  });

  async function sendAll(accountId: string, targetId: string, infohash: string): Promise<void> {
    const view = await service.view(accountId, targetId, infohash);
    for (const file of view.files) {
      for (let at = file.have; at < file.length; ) {
        const sent = await service.putChunk(accountId, targetId, infohash, file.index, at, new ArrayBuffer(Math.min(CHUNK_BYTES, file.length - at)));
        if (!sent.ok) throw new Error(sent.error);
        at = sent.have;
      }
    }
  }
  return { alpha, beta, gamma, service, placed, indexed, sendAll };
}

describe('whose boxes', () => {
  it("gives a member their own boxes that have an HTTP API, and never the pool", async () => {
    const w = world({ memberBoxes: [box(BOX_A, 'Home box', new FakeHost('alpha')), box(BOX_B, 'SSH only', null)] });
    expect((await w.service.targetsFor(MEMBER)).map((target) => target.id)).toEqual([`own-${BOX_A}`]);
    // The pool is not theirs to name, and neither is a box that is not on the account.
    const torrent = await song();
    await expect(w.service.view(MEMBER, `pool-${POOL}`, torrent.infoHash)).rejects.toMatchObject({ status: 404 });
    await expect(w.service.putChunk(MEMBER, `own-${BOX_B}`, torrent.infoHash, 0, 0, new ArrayBuffer(4))).rejects.toMatchObject({ status: 404 });
    await expect(w.service.finish(MEMBER, `pool-${POOL}`, torrent.infoHash, toBase64(torrent.torrent))).rejects.toMatchObject({ status: 404 });
  });

  it('gives an admin the pool as well, and the pool alone while their vault is locked', async () => {
    expect((await world().service.targetsFor(ADMIN)).map((target) => target.id)).toEqual([`own-${BOX_A}`, `own-${BOX_B}`, `pool-${POOL}`]);
    expect((await world({ locked: true }).service.targetsFor(ADMIN)).map((target) => target.id)).toEqual([`pool-${POOL}`]);
    // A member with a locked vault has nothing, and the error is theirs to see.
    await expect(world({ locked: true }).service.targetsFor(MEMBER)).rejects.toThrow('vault locked');
  });

  it('says so when no box can take an upload', async () => {
    const w = world({ memberBoxes: [] });
    await expect(w.service.open(MEMBER, toBase64((await song()).torrent))).rejects.toMatchObject({ status: 403 });
  });
});

describe('an upload to my own boxes', () => {
  it('sends the files to each box in turn, and each seeds with no time limit', async () => {
    const w = world();
    const torrent = await song();
    const base64 = toBase64(torrent.torrent);
    const targets = await w.service.targetsFor(ADMIN);
    expect(targets.map((target) => target.label)).toEqual(['Home box', 'Rack box', 'Vienna, AT (vienna-1)']);

    for (const [index, target] of targets.entries()) {
      const opened = await w.service.open(ADMIN, base64, target.id);
      expect(opened.targetId).toBe(target.id);
      expect(opened.view).toMatchObject({ state: 'open', where: target.label, totalBytes: torrent.totalBytes });
      expect(opened.view.magnet).toContain(`xt=urn:btih:${torrent.infoHash}`);
      expect(opened.view.magnet).toContain('tr=http%3A%2F%2Ftracker.test%2Fannounce');

      // Not before the files are there.
      await expect(w.service.finish(ADMIN, target.id, torrent.infoHash, base64)).rejects.toMatchObject({ status: 409 });
      await w.sendAll(ADMIN, target.id, torrent.infoHash);
      const done = await w.service.finish(ADMIN, target.id, torrent.infoHash, base64);
      expect(done.state).toBe('seeding');
      // Seeding on this box and every one before it; the ones after do not have it yet.
      expect(done.seeders.filter((seeder) => seeder.status === 'seeding')).toHaveLength(index + 1);
      expect(done.seeders.filter((seeder) => seeder.status === 'absent')).toHaveLength(targets.length - index - 1);
    }

    // Every box, the pool's included: limit zero, which the daemon reads as never.
    for (const host of [w.alpha, w.beta, w.gamma]) {
      expect(host.finishes).toEqual([{ hash: torrent.infoHash, seedTime: 0 }]);
      expect(host.seeds.get(torrent.infoHash)).toMatchObject({ status: 'seeding', seedTimeMs: 0 });
      // No box was asked to fetch it from a swarm.
      expect(host.adds).toEqual([]);
      // Three hours on, past the daemon's own two: still seeding.
      host.reap(Date.now() + 3 * 3_600_000);
      expect(host.seeds.get(torrent.infoHash)?.status).toBe('seeding');
    }
    // The account's own list knows where its own boxes have it (the last one sent wins the single row).
    expect(w.placed.map((row) => row.seedboxId)).toEqual([BOX_A, BOX_B]);
    // It went into the index as "seeded by BitTorrented" exactly once: when OUR pool host took it,
    // not when the member's own two boxes did. Those are not ours, and not ours to list.
    expect(w.indexed).toEqual([{ torrentBase64: base64, accountId: ADMIN }]);
  });

  it('gives a box that already had the torrent the limit, and starts it again', async () => {
    const w = world();
    const torrent = await song();
    const base64 = toBase64(torrent.torrent);
    // alpha fetched it some other way a while ago and its two hours ran out.
    await w.service.open(MEMBER, base64, `own-${BOX_A}`);
    await w.sendAll(MEMBER, `own-${BOX_A}`, torrent.infoHash);
    w.alpha.downloads.set(torrent.infoHash, { name: 'my-album', progress: 100, status: 'downloading' });
    w.alpha.finish(torrent.infoHash, 'my-album', { '01.flac': 2 * MIB, 'art/cover.jpg': MIB / 2 });
    w.alpha.daemonLimit(torrent.infoHash);
    expect(w.alpha.seeds.get(torrent.infoHash)?.status).toBe('paused');

    const done = await w.service.finish(MEMBER, `own-${BOX_A}`, torrent.infoHash, base64);
    expect(done.state).toBe('seeding');
    expect(w.indexed).toEqual([]);
    expect(w.alpha.seeds.get(torrent.infoHash)).toMatchObject({ status: 'seeding', seedTimeMs: 0 });
  });

  it('picks an upload back up where the box says it is', async () => {
    const w = world();
    const torrent = await song();
    const opened = await w.service.open(MEMBER, toBase64(torrent.torrent), `own-${BOX_B}`);
    await w.service.putChunk(MEMBER, opened.targetId, torrent.infoHash, 0, 0, new ArrayBuffer(1000));
    // The tab was closed. The same files give the same torrent, and the box says what it holds.
    const again = await w.service.open(MEMBER, toBase64((await song()).torrent), `own-${BOX_B}`);
    expect(again.view.files[0]?.have).toBe(1000);
    // With no box named, it is the account's first.
    expect((await w.service.open(MEMBER, toBase64(torrent.torrent))).targetId).toBe(`own-${BOX_A}`);
  });

  it('says what a box said when it cannot take the upload, and nothing about a box that is not yours', async () => {
    const w = world();
    const base64 = toBase64((await song()).torrent);
    w.alpha.noUploads = true;
    w.beta.up = false;
    await expect(w.service.open(MEMBER, base64, `own-${BOX_A}`)).rejects.toThrow(/1\.13\.1 or newer/);
    await expect(w.service.open(MEMBER, base64, `own-${BOX_B}`)).rejects.toThrow(/did not answer/);
    await expect(w.service.open(MEMBER, base64, `pool-${POOL}`)).rejects.toMatchObject({ status: 404 });
  });

  it('refuses what is not a torrent, another torrent at finish, and a chunk out of bounds', async () => {
    const w = world();
    const torrent = await song();
    await expect(w.service.open(MEMBER, 'bm90IGEgdG9ycmVudA==')).rejects.toBeInstanceOf(OwnSeedError);
    await expect(w.service.open(MEMBER, '')).rejects.toBeInstanceOf(OwnSeedError);

    const opened = await w.service.open(MEMBER, toBase64(torrent.torrent));
    const other = await createTorrent([{ path: ['x'], file: new Blob([new Uint8Array(MIB).fill(9)]) }], { name: 'x' });
    await expect(w.service.finish(MEMBER, opened.targetId, torrent.infoHash, toBase64(other.torrent))).rejects.toThrow('different torrent');
    await expect(w.service.putChunk(MEMBER, opened.targetId, torrent.infoHash, 0, 0, new ArrayBuffer(0))).rejects.toMatchObject({ status: 400 });
    await expect(w.service.putChunk(MEMBER, opened.targetId, torrent.infoHash, 0, 0, new ArrayBuffer(MAX_CHUNK_BYTES + 1))).rejects.toMatchObject({ status: 413 });
    expect(await w.service.putChunk(MEMBER, opened.targetId, torrent.infoHash, 0, 5000, new ArrayBuffer(10))).toMatchObject({ ok: false, status: 409, have: 0 });
  });
});
