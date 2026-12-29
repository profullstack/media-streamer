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
import { readTorrent } from '@/lib/seedbox/torrent-file';

export const ADD_TOKEN = 'add-token';
export const FILES_TOKEN = 'files-token';

type Entry = number | Record<string, number>;

/** One upload a host was handed: the torrent's files and how much of each has arrived. */
export interface FakeUpload {
  name: string;
  files: { path: string; length: number; have: number }[];
}

/**
 * Just enough bencode to read a torrent's name and file list, which is what the
 * real daemon gets from parse-torrent. Strings are read as UTF-8 except the
 * piece hashes, which nothing here looks at.
 */
function decode(buf: Buffer, at = 0): { value: unknown; end: number } {
  const byte = String.fromCharCode(buf[at] as number);
  if (byte === 'i') {
    const end = buf.indexOf(0x65, at);
    return { value: Number(buf.toString('ascii', at + 1, end)), end: end + 1 };
  }
  if (byte === 'l' || byte === 'd') {
    const items: unknown[] = [];
    let cursor = at + 1;
    while (buf[cursor] !== 0x65) {
      const next = decode(buf, cursor);
      items.push(next.value);
      cursor = next.end;
    }
    if (byte === 'l') return { value: items, end: cursor + 1 };
    const dict: Record<string, unknown> = {};
    for (let i = 0; i < items.length; i += 2) dict[String(items[i])] = items[i + 1];
    return { value: dict, end: cursor + 1 };
  }
  const colon = buf.indexOf(0x3a, at);
  const length = Number(buf.toString('ascii', at, colon));
  return { value: buf.toString('utf8', colon + 1, colon + 1 + length), end: colon + 1 + length };
}

/** The files of a .torrent as a host lists them: paths under its download folder. */
export function torrentFiles(torrentBase64: string): { name: string; files: { path: string; length: number }[] } | null {
  try {
    const meta = decode(Buffer.from(torrentBase64, 'base64')).value as { info?: Record<string, unknown> };
    const info = meta.info;
    if (!info || typeof info.name !== 'string') return null;
    if (Array.isArray(info.files)) {
      return {
        name: info.name,
        files: (info.files as { length: number; path: string[] }[]).map((file) => ({ path: [info.name, ...file.path].join('/'), length: file.length })),
      };
    }
    return { name: info.name, files: [{ path: info.name, length: Number(info.length) }] };
  } catch {
    return null;
  }
}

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
  /** Peers that connected in since the daemon started, as GET /network reports it. */
  incoming = 0;
  /** Uploads registered with POST /upload, by infohash. */
  uploads = new Map<string, FakeUpload>();
  /** A daemon from before the upload API (older than 1.13.1): every /upload route is "not found". */
  noUploads = false;
  /** The disk is full: registering an upload answers 507. */
  full = false;
  /** Every finish call: which torrent, and with what seed limit. */
  finishes: { hash: string; seedTime?: unknown }[] = [];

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

  /** The listing every /upload route answers with. */
  private listing(hash: string, upload: FakeUpload): Record<string, unknown> {
    const download = this.downloads.get(hash);
    // A torrent added as a bare magnet has no metadata yet, and still takes bytes.
    const state = this.seeds.has(hash) ? 'seeding' : download && download.name !== '(unknown)' ? 'checking' : 'open';
    return {
      ok: true,
      infoHash: hash,
      name: upload.name,
      totalBytes: upload.files.reduce((total, file) => total + file.length, 0),
      state,
      progress: state === 'seeding' ? 100 : state === 'checking' ? (download?.progress ?? 0) : 0,
      files: upload.files.map((file, index) => ({ index, ...file })),
    };
  }

  /** torlink's upload API (serve.ts, 1.13.1), with its rules: no holes, nothing past the end, nothing once added. */
  private upload(pathname: string, method: string, body: Record<string, unknown>, raw: { query: URLSearchParams; bytes: number }): Response {
    const notFound = (): Response => Response.json({ error: 'not found' }, { status: 404 });
    if (this.noUploads) return notFound();
    const [, , hashPart, tail] = pathname.split('/');
    const hash = (hashPart ?? '').toLowerCase();

    if (method === 'POST' && pathname === '/upload') {
      const torrent = torrentFiles(String(body.torrent ?? ''));
      const id = this.hashOf(String(body.torrent ?? ''));
      if (!torrent || !id) return Response.json({ error: 'invalid .torrent' }, { status: 400 });
      if (this.full) return Response.json({ error: 'not enough free disk space' }, { status: 507 });
      if (!this.uploads.has(id)) this.uploads.set(id, { name: torrent.name, files: torrent.files.map((file) => ({ ...file, have: 0 })) });
      return Response.json(this.listing(id, this.uploads.get(id) as FakeUpload));
    }

    const upload = this.uploads.get(hash);
    if (!upload) return Response.json({ error: 'no such upload' }, { status: 404 });
    if (method === 'GET' && tail === undefined) return Response.json(this.listing(hash, upload));

    if (method === 'DELETE' && tail === undefined) {
      if (this.has(hash)) return Response.json({ error: 'torrent is in the queue; use /control' }, { status: 409 });
      this.uploads.delete(hash);
      this.disk.delete(upload.name);
      return Response.json({ ok: true });
    }

    if (method === 'POST' && tail === 'finish') {
      const missing = upload.files.filter((file) => file.have !== file.length);
      if (missing.length > 0) return Response.json({ error: 'incomplete', missing }, { status: 409 });
      this.finishes.push({ hash, ...(body.seedTime !== undefined ? { seedTime: body.seedTime } : {}) });
      if (this.seeds.has(hash)) {
        const seed = this.seeds.get(hash) as { status: string; seedTimeMs?: number };
        if (typeof body.seedTime === 'number') seed.seedTimeMs = body.seedTime * 1000;
        seed.status = 'seeding';
        return Response.json({ ok: true, outcome: 'duplicate', infoHash: hash });
      }
      // A bare magnet that never got metadata is replaced; the files verify at once here.
      this.downloads.set(hash, {
        name: upload.name,
        progress: 100,
        status: 'downloading',
        ...(typeof body.seedTime === 'number' ? { seedTimeMs: body.seedTime * 1000 } : {}),
      });
      const entry: Entry =
        upload.files.length === 1 && upload.files[0]?.path === upload.name
          ? (upload.files[0] as { length: number }).length
          : Object.fromEntries(upload.files.map((file) => [file.path.slice(upload.name.length + 1), file.length]));
      this.finish(hash, upload.name, entry);
      return Response.json({ ok: true, outcome: 'added', infoHash: hash });
    }

    if (method === 'PUT' && tail !== undefined && /^\d+$/.test(tail)) {
      const file = upload.files[Number(tail)];
      if (!file) return notFound();
      if (this.listing(hash, upload).state !== 'open') return Response.json({ error: 'torrent already added' }, { status: 409 });
      const offset = Number(raw.query.get('offset'));
      if (!Number.isInteger(offset) || offset < 0) return Response.json({ error: 'bad offset' }, { status: 400 });
      if (offset > file.have) return Response.json({ error: 'offset beyond what is on disk', have: file.have }, { status: 409 });
      if (offset + raw.bytes > file.length) return Response.json({ error: 'past the end of the file' }, { status: 413 });
      file.have = Math.max(file.have, offset + raw.bytes);
      return Response.json({ ok: true, index: Number(tail), have: file.have });
    }
    return notFound();
  }

  /** The infohash of a base64 .torrent: SHA-1 over its info dictionary, as every client computes it. */
  private hashOf(torrentBase64: string): string {
    return readTorrent(Buffer.from(torrentBase64, 'base64'))?.infoHash ?? '';
  }

  api(
    pathname: string,
    method: string,
    auth: string,
    body: Record<string, unknown>,
    raw: { query: URLSearchParams; bytes: number } = { query: new URLSearchParams(), bytes: 0 }
  ): Response {
    this.hits.push(pathname);
    this.reap();
    if (pathname === '/health') return Response.json({ ok: true });
    if (auth !== `Bearer ${ADD_TOKEN}`) return Response.json({ error: 'unauthorized' }, { status: 401 });
    if (pathname === '/upload' || pathname.startsWith('/upload/')) return this.upload(pathname, method, body, raw);

    if (method === 'POST' && pathname === '/add') {
      // A .torrent in the body is read for its infohash, as torlink does; the add is recorded under that hash.
      const posted = typeof body.torrent === 'string' ? this.hashOf(body.torrent) : '';
      const magnet = posted ? `magnet:?xt=urn:btih:${posted}` : String(body.magnet ?? '');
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

    if (method === 'GET' && pathname === '/network') {
      return Response.json({ interface: null, address: null, online: true, peerPort: 51413, incoming: this.incoming });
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
    if (url.port === '9161') {
      // An upload's chunk is raw bytes; everything else torlink is sent is JSON.
      const binary = init.body instanceof ArrayBuffer || ArrayBuffer.isView(init.body);
      const body = init.body && !binary ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      return host.api(url.pathname, method, auth, body, {
        query: url.searchParams,
        bytes: binary ? (init.body as ArrayBuffer | ArrayBufferView).byteLength : 0,
      });
    }
    return host.files(url.pathname, method, auth);
  };
}
