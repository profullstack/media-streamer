/**
 * Fake seedbox hosts for tests: torlink's add-API and file server, in memory.
 *
 * Each FakeHost answers the routes TorlinkClient speaks (/health, /add,
 * /control, /downloads, and the file server) from its own state, and
 * `poolFetch` routes a request to the right host by hostname. A host that is
 * `up = false` refuses the connection, the way a box that never came back from
 * a reboot does. Nothing here opens a socket, so no test using it can reach the
 * torlink daemon that runs on the machine the tests run on.
 */
import type { RentalHost } from '@/lib/seedbox/rental/hosts';

export const ADD_TOKEN = 'add-token';
export const FILES_TOKEN = 'files-token';

type Entry = number | Record<string, number>;

export class FakeHost {
  up = true;
  downloads = new Map<string, { name: string; progress: number; status: string; seedTimeMs?: number }>();
  seeds = new Map<string, { name: string; status: string; completedAt: number; seedTimeMs?: number }>();
  /** Top-level entries: a file (size) or a directory of files. */
  disk = new Map<string, Entry>();
  adds: { magnet: string; seedTime?: unknown }[] = [];
  controls: { id: string; action: string; seedTime?: unknown }[] = [];
  /** Every add-API path asked for, in order, so a test can count requests. */
  hits: string[] = [];
  /**
   * Behave like the torlink our hosts ran until 2026-12-29 (@profullstack/torlink
   * 1.5.1): no seed limit per torrent. /add ignores `seedTime`, the `seed-time`
   * control action is "unknown-action", and nothing reports seedTimeMs or
   * seedUntil. Give such a host a `daemonSeedTimeMs` and it behaves the way that
   * daemon really does: see `reap`.
   */
  legacy = false;
  /**
   * The daemon's own `--seed-time`, in milliseconds; 0 is a daemon started
   * without one. Our hosts run with two hours.
   */
  daemonSeedTimeMs = 0;
  /** `start-seed` is acknowledged but the torrent does not start (a broken copy). */
  stuck = false;
  /** Bytes every seed reports as uploaded. */
  uploaded = 0;

  constructor(readonly name: string) {}

  /** The download finished: it moves to the seeds, and its files are on disk. */
  finish(hash: string, name: string, entry: Entry, completedAt = Date.now()): void {
    const download = this.downloads.get(hash);
    this.downloads.delete(hash);
    this.seeds.set(hash, {
      name,
      status: 'seeding',
      completedAt,
      ...(download?.seedTimeMs !== undefined ? { seedTimeMs: download.seedTimeMs } : {}),
    });
    this.disk.set(name, entry);
  }

  /** The torrent vanishes from the host, files and all. */
  lose(hash: string): void {
    const name = this.seeds.get(hash)?.name ?? this.downloads.get(hash)?.name;
    this.downloads.delete(hash);
    this.seeds.delete(hash);
    if (name) this.disk.delete(name);
  }

  has(hash: string): boolean {
    return this.downloads.has(hash) || this.seeds.has(hash);
  }

  /** The daemon's own limit ran out: it stops seeding the torrent and keeps the files. */
  daemonLimit(hash: string): void {
    const seed = this.seeds.get(hash);
    if (seed) seed.status = 'paused';
  }

  /**
   * torlink's seed reaper, which the real daemon runs every thirty seconds: a
   * seeding torrent is stopped once it has been FINISHED for longer than its
   * limit. The limit is the torrent's own when it has one and the daemon's
   * otherwise, and the clock is when the download completed, never when seeding
   * last started. That last part is the whole point of modelling it: on a
   * daemon without per-torrent limits, `start-seed` on a torrent already past
   * the daemon's limit seeds for at most one sweep and is stopped again. The
   * fake runs a sweep before answering every request, which is as close to
   * "within thirty seconds" as a test with a frozen clock gets.
   */
  reap(now = Date.now()): void {
    for (const seed of this.seeds.values()) {
      if (seed.status !== 'seeding') continue;
      const limit = seed.seedTimeMs ?? this.daemonSeedTimeMs;
      if (limit > 0 && now - seed.completedAt >= limit) seed.status = 'paused';
    }
  }

  /** The seed limit of the last /add or seed-time control for a torrent, in seconds. */
  lastSeedTime(hash: string): unknown {
    const set = [...this.controls].reverse().find((control) => control.id === hash && control.action === 'seed-time');
    return set ? set.seedTime : [...this.adds].reverse().find((add) => add.magnet.includes(hash))?.seedTime;
  }

  api(pathname: string, method: string, auth: string, body: Record<string, unknown>): Response {
    this.hits.push(pathname);
    this.reap();
    if (pathname === '/health') return Response.json({ ok: true });
    if (auth !== `Bearer ${ADD_TOKEN}`) return Response.json({ error: 'unauthorized' }, { status: 401 });

    if (method === 'POST' && pathname === '/add') {
      const magnet = String(body.magnet ?? '');
      const hash = /btih:([0-9a-f]{40})/i.exec(magnet)?.[1]?.toLowerCase();
      if (!hash) return Response.json({ error: 'invalid magnet or info hash' }, { status: 400 });
      this.adds.push({ magnet, seedTime: body.seedTime });
      // A torrent the host already has keeps the limit it had: torlink ignores seedTime here.
      if (this.has(hash)) return Response.json({ ok: true, outcome: 'duplicate' });
      this.downloads.set(hash, {
        name: '(unknown)',
        progress: 10,
        status: 'downloading',
        ...(typeof body.seedTime === 'number' && !this.legacy ? { seedTimeMs: body.seedTime * 1000 } : {}),
      });
      return Response.json({ ok: true, outcome: 'added' });
    }

    if (method === 'POST' && pathname === '/control') {
      const id = String(body.id ?? '');
      const action = String(body.action ?? '');
      this.controls.push({ id, action, ...(body.seedTime !== undefined ? { seedTime: body.seedTime } : {}) });
      const download = this.downloads.get(id);
      const seed = this.seeds.get(id);
      if (!download && !seed) return Response.json({ error: 'not found' }, { status: 404 });
      if (action === 'pause' && download) download.status = 'paused';
      if (action === 'resume' && download) download.status = 'downloading';
      if (action === 'start-seed' && seed && !this.stuck) seed.status = 'seeding';
      if (action === 'seed-time' && this.legacy) return Response.json({ ok: false, error: 'unknown-action' }, { status: 400 });
      if (action === 'seed-time') {
        const target = seed ?? download;
        if (target && typeof body.seedTime === 'number') target.seedTimeMs = body.seedTime * 1000;
        else if (target) delete target.seedTimeMs;
      }
      if (action === 'delete' || action === 'remove') {
        if (action === 'delete') this.lose(id);
        this.downloads.delete(id);
        this.seeds.delete(id);
      }
      return Response.json({ ok: true, id, action });
    }

    if (method === 'GET' && pathname === '/downloads') {
      return Response.json({
        downloads: [...this.downloads].map(([id, d]) => ({ id, name: d.name, status: d.status, progress: d.progress, peers: 3, speed: 100 })),
        seeds: [...this.seeds].map(([id, s]) => ({
          id,
          name: s.name,
          status: s.status,
          peers: 2,
          uploaded: this.uploaded,
          ...(s.seedTimeMs !== undefined ? { seedTimeMs: s.seedTimeMs, seedUntil: s.seedTimeMs > 0 ? s.completedAt + s.seedTimeMs : null } : {}),
        })),
      });
    }
    return Response.json({ error: 'not found' }, { status: 404 });
  }

  files(pathname: string, method: string, auth: string): Response {
    if (auth !== `Bearer ${FILES_TOKEN}`) return Response.json({ error: 'unauthorized' }, { status: 401 });
    const parts = pathname.split('/').filter(Boolean).map(decodeURIComponent);
    const top = this.disk.get(parts[0] ?? '');
    if (top === undefined) return Response.json({ error: 'not found' }, { status: 404 });
    const file = (size: number): Response =>
      new Response(null, { headers: { 'accept-ranges': 'bytes', 'content-length': String(size) } });
    if (typeof top === 'number') return parts.length === 1 ? file(top) : Response.json({ error: 'not found' }, { status: 404 });
    const rel = parts.slice(1).join('/');
    if (top[rel] !== undefined) return file(top[rel]);
    // A directory: its direct children, files and subdirectories.
    const prefix = rel ? `${rel}/` : '';
    const children = new Map<string, { name: string; type: string; size?: number }>();
    for (const [path, size] of Object.entries(top)) {
      if (!path.startsWith(prefix)) continue;
      const [head, ...rest] = path.slice(prefix.length).split('/');
      children.set(head, rest.length ? { name: head, type: 'dir' } : { name: head, type: 'file', size });
    }
    if (children.size === 0) return Response.json({ error: 'not found' }, { status: 404 });
    return new Response(method === 'HEAD' ? null : JSON.stringify({ entries: [...children.values()] }), {
      headers: { 'content-type': 'application/json' },
    });
  }
}

/** The rental host row and env values that point at a FakeHost. */
export function hostRow(fake: FakeHost, overrides: Partial<RentalHost> = {}): { host: RentalHost; env: Record<string, string> } {
  const tag = fake.name.toUpperCase();
  return {
    host: {
      id: `host-${fake.name}`,
      slug: fake.name,
      label: 'BitTorrented seedbox',
      region: 'Test',
      priceUsdPerGb: 0.008,
      capacityGb: 1000,
      freeGb: 1000,
      addApiUrlEnv: `SEEDBOX_RENTAL_${tag}_ADD_URL`,
      filesUrlEnv: `SEEDBOX_RENTAL_${tag}_FILES_URL`,
      addTokenEnv: `SEEDBOX_RENTAL_${tag}_ADD_TOKEN`,
      filesTokenEnv: `SEEDBOX_RENTAL_${tag}_FILES_TOKEN`,
      active: true,
      ...overrides,
    },
    env: {
      [`SEEDBOX_RENTAL_${tag}_ADD_URL`]: `http://${fake.name}.test:9161`,
      [`SEEDBOX_RENTAL_${tag}_FILES_URL`]: `http://${fake.name}.test:9160`,
      [`SEEDBOX_RENTAL_${tag}_ADD_TOKEN`]: ADD_TOKEN,
      [`SEEDBOX_RENTAL_${tag}_FILES_TOKEN`]: FILES_TOKEN,
    },
  };
}

/** One fetch for the whole pool: `<name>.test:9161` is a host's add-API, `:9160` its files. */
export function poolFetch(hosts: FakeHost[]): typeof fetch {
  return async (input, init = {}) => {
    const url = new URL(String(input));
    const host = hosts.find((candidate) => url.hostname === `${candidate.name}.test`);
    if (!host || !host.up) throw new TypeError('fetch failed');
    const auth = new Headers(init.headers).get('authorization') ?? '';
    const method = init.method ?? 'GET';
    if (url.port === '9161') return host.api(url.pathname, method, auth, init.body ? JSON.parse(String(init.body)) : {});
    return host.files(url.pathname, method, auth);
  };
}
