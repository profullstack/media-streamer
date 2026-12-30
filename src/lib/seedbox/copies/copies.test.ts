// @vitest-environment node
import { beforeEach, describe, expect, it } from 'vitest';

import { FakeHost, hostRow, poolFetch } from '@/lib/openswarm/testing/fake-torlink';
import { connectHost, type RentalHost } from '../rental/hosts';
import { MemoryRentalRepo } from '../rental/memory-repo';
import { TorlinkClient } from '../rental/torlink';
import type { CopyRepo, CopyRow, Wanted } from './repository';
import { GONE_MS, RETRY_MS, STALL_MS, createCopyService } from './service';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const GB = 1e9;

let clock: number;
beforeEach(() => {
  clock = Date.parse('2026-12-30T00:00:00Z');
});

function memoryRepo() {
  const wanted = new Map<string, Wanted['why']>();
  const rows = new Map<string, CopyRow>();
  const personal = new Set<string>();
  const repo: CopyRepo = {
    listWanted: async () => [...wanted].map(([infohash, why]) => ({ infohash, why })),
    isWanted: async (infohash) => wanted.has(infohash),
    isPersonal: async (infohash) => personal.has(infohash),
    torrentFor: async () => null,
    listCopies: async () => [...rows.values()].map((row) => ({ ...row })),
    putCopy: async (row) => void rows.set(`${row.hostId}:${row.infohash}`, { ...row }),
    dropCopy: async (hostId, infohash) => void rows.delete(`${hostId}:${infohash}`),
    keep: async () => {},
  };
  return { repo, wanted, rows, personal };
}

function world(free: Partial<Record<'alpha' | 'beta' | 'gamma', number | null>> = {}) {
  const fakes = { alpha: new FakeHost('alpha'), beta: new FakeHost('beta'), gamma: new FakeHost('gamma') };
  const made = Object.values(fakes).map((fake) => hostRow(fake, { freeGb: free[fake.name as 'alpha'] === undefined ? 1000 : free[fake.name as 'alpha'] }));
  const hosts: RentalHost[] = made.map((row) => row.host);
  const env = Object.assign({}, ...made.map((row) => row.env)) as Record<string, string>;
  const fetchImpl = poolFetch(Object.values(fakes));
  const memory = memoryRepo();
  const rented = new MemoryRentalRepo();
  const leases: { hostId: string; infohash: string; measuredBytes: number | null }[] = [];
  const service = createCopyService({
    repo: memory.repo,
    hosts: async () => hosts,
    leases: async () => leases,
    rented,
    torlink: (host) => {
      const conn = connectHost(host, (name) => env[name]);
      return conn ? new TorlinkClient(conn, fetchImpl) : null;
    },
    now: () => new Date(clock),
  });
  const state = (box: string, hash = A) => memory.rows.get(`host-${box}:${hash}`)?.state;
  return { ...fakes, ...memory, hosts, leases, rented, service, state, tick: () => service.tick() };
}

/** alpha has all of it, and it is wanted. */
function seeded(why: Wanted['why'] = 'paid', free = {}) {
  const w = world(free);
  w.alpha.finish(A, 'Album', { 'one.mp3': 4 * GB, 'two.mp3': 6 * GB });
  w.wanted.set(A, why);
  return w;
}

describe('every box seeds what one of them seeds', () => {
  it('gives it to every other box, once, and keeps all of them seeding with no limit', async () => {
    const w = seeded();
    expect(await w.tick()).toMatchObject({ boxes: 3, wanted: 1, added: 2, errors: [] });
    expect([w.beta.has(A), w.gamma.has(A)]).toEqual([true, true]);
    // The box it came from is not ours to delete from.
    expect([w.state('alpha'), w.state('beta'), w.state('gamma')]).toEqual([undefined, 'copy', 'copy']);
    expect(w.rows.get(`host-beta:${A}`)?.sizeBytes).toBe(10 * GB);

    expect(await w.tick()).toMatchObject({ added: 0 });
    expect(w.beta.adds).toHaveLength(1);

    w.beta.finish(A, 'Album', { 'one.mp3': 4 * GB, 'two.mp3': 6 * GB });
    w.alpha.daemonLimit(A);
    await w.tick();
    for (const box of [w.alpha, w.beta]) expect(box.seeds.get(A)).toMatchObject({ status: 'seeding', seedTimeMs: 0 });
  });

  it('waits until one box has all of it, and leaves alone what nobody asked to keep', async () => {
    const w = world();
    w.wanted.set(A, 'paid');
    w.alpha.downloads.set(A, { name: 'Album', progress: 60, status: 'downloading' });
    w.alpha.finish(B, 'Just downloaded', 5 * GB);
    expect(await w.tick()).toMatchObject({ added: 0 });
    expect(w.beta.adds).toHaveLength(0);
    expect(w.alpha.controls).toHaveLength(0);
  });

  it('catches up a box that was down', async () => {
    const w = seeded();
    w.gamma.up = false;
    expect(await w.tick()).toMatchObject({ boxes: 2, added: 1 });
    w.gamma.up = true;
    expect(await w.tick()).toMatchObject({ boxes: 3, added: 1 });
    expect(w.state('gamma')).toBe('copy');
  });

  it("leaves the seed limit of the house's own lease to the house", async () => {
    const w = seeded();
    w.leases.push({ hostId: 'host-alpha', infohash: A, measuredBytes: 10 * GB });
    await w.tick();
    expect(w.alpha.controls).toHaveLength(0);
  });
});

describe('room', () => {
  it('uses at most half of what a box says is free, and none of a box that says nothing', async () => {
    const w = seeded('paid', { beta: 19, gamma: null });
    expect(await w.tick()).toMatchObject({ added: 0, noRoom: 2 });
    w.hosts[1].freeGb = 20;
    expect(await w.tick()).toMatchObject({ added: 1, noRoom: 1 });
  });

  it('counts paid work on the box, and waits while its size is unknown', async () => {
    const w = seeded('paid', { beta: 30, gamma: 30 });
    w.leases.push({ hostId: 'host-beta', infohash: B, measuredBytes: 21 * GB }, { hostId: 'host-gamma', infohash: B, measuredBytes: null });
    expect(await w.tick()).toMatchObject({ added: 0, noRoom: 2 });
    w.leases[0].measuredBytes = 20 * GB;
    expect(await w.tick()).toMatchObject({ added: 1 });
  });

  it('has one unfinished copy per box at a time', async () => {
    const w = seeded();
    w.alpha.finish(B, 'Other', 2 * GB);
    w.wanted.set(B, 'paid');
    expect(await w.tick()).toMatchObject({ added: 2 });
    expect(w.beta.has(B)).toBe(false);
    w.beta.finish(A, 'Album', { 'one.mp3': 1 });
    expect(await w.tick()).toMatchObject({ added: 1 });
    expect(w.beta.has(B)).toBe(true);
  });
});

describe('files that are not ours', () => {
  it('never adds a torrent over the same name, listed or only on disk', async () => {
    const w = seeded();
    w.beta.finish(B, 'album', 3 * GB);
    w.gamma.disk.set('Album', 3 * GB);
    expect(await w.tick()).toMatchObject({ added: 0, nameTaken: 2 });
    expect([w.beta.adds, w.gamma.adds]).toEqual([[], []]);
  });

  it('takes its own copies off when nobody wants the torrent, and only those', async () => {
    const w = seeded();
    w.gamma.finish(A, 'Album', 10 * GB); // there by somebody else's hand
    await w.tick();
    w.wanted.clear();
    expect(await w.tick()).toMatchObject({ removed: 1 });
    expect([w.alpha.has(A), w.beta.has(A), w.gamma.has(A)]).toEqual([true, false, true]);
    expect(w.rows.size).toBe(0);
  });

  it("does not delete a torrent a member also has in their own list", async () => {
    const w = seeded();
    await w.tick();
    w.wanted.clear();
    w.personal.add(A);
    expect(await w.tick()).toMatchObject({ removed: 0 });
    expect(w.beta.has(A)).toBe(true);
    expect(w.rows.size).toBe(0);
  });

  it('keeps asking a box that was down when its copy had to go', async () => {
    const w = seeded();
    await w.tick();
    w.wanted.clear();
    w.beta.up = false;
    expect(await w.tick()).toMatchObject({ removed: 1 });
    expect(w.state('beta')).toBe('copy');
    w.beta.up = true;
    expect(await w.tick()).toMatchObject({ removed: 1 });
    expect(w.beta.has(A)).toBe(false);
  });

  it('deletes nothing when what is wanted cannot be read, or turns out wanted after all', async () => {
    const w = seeded();
    await w.tick();
    const list = w.repo.listWanted;
    w.repo.listWanted = async () => { throw new Error('down'); };
    await expect(w.tick()).rejects.toThrow('down');
    w.repo.listWanted = async () => [];
    expect(await w.tick()).toMatchObject({ removed: 0 });
    w.repo.listWanted = list;
    expect(w.beta.has(A)).toBe(true);
  });
});

describe('copies that go missing or never arrive', () => {
  it('puts a paid one back at once', async () => {
    const w = seeded();
    await w.tick();
    w.beta.lose(A);
    expect(await w.tick()).toMatchObject({ added: 1 });
  });

  it('does not put a free upload back where somebody deleted it, and does not mistake a restart for that', async () => {
    const w = seeded('kept');
    w.beta.finish(A, 'Album', 10 * GB);
    w.gamma.finish(A, 'Album', 10 * GB);
    await w.tick();
    expect(w.state('beta')).toBe('present');

    const seeds = w.gamma.seeds;
    w.gamma.seeds = new Map(); // its daemon is starting and lists nothing yet
    w.beta.lose(A);
    await w.tick();
    w.gamma.seeds = seeds;
    clock += GONE_MS + 1;
    await w.tick();
    await w.tick();
    expect([w.state('beta'), w.state('gamma')]).toEqual(['gone', 'present']);
    expect([w.beta.adds, w.gamma.adds]).toEqual([[], []]);

    // Paid for now: that outranks it.
    w.wanted.set(A, 'paid');
    expect(await w.tick()).toMatchObject({ added: 1 });
  });

  it('takes off a copy that never got going, and tries again later', async () => {
    const w = seeded();
    await w.tick();
    (w.beta.downloads.get(A) as { progress: number }).progress = 0;
    clock += STALL_MS + 1;
    await w.tick();
    expect(w.beta.has(A)).toBe(false);
    expect(w.state('beta')).toBe('failed');
    expect(await w.tick()).toMatchObject({ added: 0 });
    clock += RETRY_MS;
    expect(await w.tick()).toMatchObject({ added: 1 });
  });
});
