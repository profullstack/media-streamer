/**
 * The shared rental host's torlink, spoken to server-side only.
 *
 * torlink (torlnk 1.11) has ONE download directory and no per-torrent path option on
 * POST /add, so per-renter isolation is done here: every torrent is tied to a renter in
 * seedbox_rental_torrents by infohash, every listing is filtered through that table, and
 * files are reached only through our proxy under the name torlink reports for an
 * infohash the renter owns. The API shapes used:
 *
 *   POST /add      { magnet, seedTime? }    -> { ok, outcome: added|duplicate }
 *   POST /control  { id, action, seedTime? }-> { ok } | 404 (actions: pause, resume, delete, seed-time, ...)
 *   GET  /downloads                         -> { downloads: [{id,name,status,progress,...}], seeds: [{id,name,status,...}] }
 *   files: GET <dir>/ -> { entries: [{name,type,size}] }; GET/HEAD <file> -> bytes, Accept-Ranges: bytes
 *
 * id is the lowercase hex infohash. A torrent moves from `downloads` to `seeds` when it
 * finishes, so "in seeds" is what complete means. /downloads reports no byte sizes, so a
 * finished torrent is measured on the file server.
 *
 * Seed time. Our daemons run with `--seed-time 2h`: two hours after a torrent finishes
 * torlink stops seeding it (the files stay, and its `seeds` entry reads `paused`). A
 * torrent that has to keep seeding carries its own limit, `seedTime` on /add or on the
 * `seed-time` control action, counted from when the download finished. It is a number
 * of seconds here; torlink also takes "30d" or "2h", and reads 0 as "never stop". /add
 * ignores `seedTime` for a torrent the host already has (outcome `duplicate`), so a
 * caller reusing a copy sets it with the control action instead.
 */

import { buildSeedboxDirUrl, buildSeedboxFileUrl, filesAuthHeaders } from '@/lib/seedbox/files';
import { buildAuthHeaders } from '@/lib/seedbox/http-transport';
import type { HostConnection } from './hosts';

export interface TorlinkTorrent {
  infohash: string;
  name: string | null;
  status: string;
  progress: number;
  peers: number;
  speed: number;
  complete: boolean;
  /** Bytes uploaded as the daemon counts them (since it last started), when it says. */
  uploaded?: number;
  /**
   * A finished torrent's own seed limit in ms, when it has one (0 = never stop). Absent
   * means the daemon-wide default applies, which torlink does not report.
   */
  seedTimeMs?: number;
  /** When that own limit falls due (epoch ms), or null for a limit of 0. */
  seedUntil?: number | null;
}

export interface FileEntry {
  /** Path relative to the torrent's own top entry ('' for a single-file torrent). */
  path: string;
  size: number;
}

export interface SizedTree {
  files: FileEntry[];
  totalBytes: number;
  truncated: boolean;
}

/** One file of an upload as the host sees it. `path` is relative to its download folder. */
export interface UploadFile {
  index: number;
  path: string;
  length: number;
  /** Bytes of it on the host's disk. */
  have: number;
}

/**
 * Where an upload stands on a host. `open`: it takes bytes. `checking`: the torrent was
 * added and the host is hashing what it holds. `seeding`: every piece checked out.
 */
export interface UploadListing {
  infohash: string;
  name: string;
  totalBytes: number;
  state: 'open' | 'checking' | 'seeding';
  /** 0 to 100 while checking. */
  progress: number;
  files: UploadFile[];
}

/** `status` 0 means the host did not answer at all. */
export type UploadAnswer<T> = { ok: true; value: T } | { ok: false; status: number; error: string; have?: number };

function toListing(body: Record<string, unknown>): UploadListing | null {
  if (typeof body.infoHash !== 'string' || !Array.isArray(body.files)) return null;
  const files: UploadFile[] = [];
  for (const raw of body.files as Record<string, unknown>[]) {
    if (typeof raw?.index !== 'number' || typeof raw.path !== 'string' || typeof raw.length !== 'number') return null;
    files.push({ index: raw.index, path: raw.path, length: raw.length, have: typeof raw.have === 'number' ? raw.have : 0 });
  }
  const state = body.state === 'checking' || body.state === 'seeding' ? body.state : 'open';
  return {
    infohash: body.infoHash.toLowerCase(),
    name: typeof body.name === 'string' ? body.name : '',
    totalBytes: typeof body.totalBytes === 'number' ? body.totalBytes : files.reduce((total, file) => total + file.length, 0),
    state,
    progress: typeof body.progress === 'number' ? Math.max(0, Math.min(100, body.progress)) : state === 'seeding' ? 100 : 0,
    files,
  };
}

const MAX_DEPTH = 10;
const MAX_ENTRIES = 10_000;

const TORLINK_MAGNET_KEYS = new Set(['dn', 'tr', 'ws']);

/**
 * The magnet as torlink 1.11 accepts it: `xt` as the lowercase hex infohash, then only
 * `dn`, `tr` and `ws`. torlink answers 400 "invalid magnet or info hash" to a valid magnet
 * that carries `xs` (exact source), which many magnets do (2026-12-02: Sintel's magnet from
 * webtorrent.io was refused live). Indexed keys (`tr.1`) are folded to their base name.
 */
export function torlinkMagnet(raw: string, infohash: string): string {
  const query = raw.trim().replace(/^magnet:\?/i, '');
  const parts = [`xt=urn:btih:${infohash.toLowerCase()}`];
  for (const [key, value] of new URLSearchParams(query)) {
    const base = key.toLowerCase().replace(/\.\d+$/, '');
    if (TORLINK_MAGNET_KEYS.has(base) && value) parts.push(`${base}=${encodeURIComponent(value)}`);
  }
  return `magnet:?${parts.join('&')}`;
}

function withTimeout(ms: number): { signal: AbortSignal; done: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  return { signal: controller.signal, done: () => clearTimeout(timer) };
}

function cleanName(name: unknown): string | null {
  if (typeof name !== 'string') return null;
  const n = name.trim();
  return n && n !== '(unknown)' ? n : null;
}

export type TorlinkAction = 'pause' | 'resume' | 'delete' | 'remove' | 'seed-time' | 'start-seed';

/**
 * A seed limit as torlink takes it: whole seconds, at least one. Zero is refused on
 * purpose: to torlink it means "never stop seeding this", which nothing here should ask
 * for by rounding a small number down.
 */
/**
 * The one way to ask for no limit: a caller says `forever`, by name. It is the owner's
 * own torrent on the owner's own box (src/lib/seedbox/own-seed.ts), never a number that
 * happened to round down.
 */
const SEED_FOREVER = 0;

function seedTimeField(seconds: number | undefined): number | undefined {
  if (seconds === undefined || !Number.isFinite(seconds)) return undefined;
  return Math.max(1, Math.ceil(seconds));
}

export class TorlinkClient {
  constructor(
    private readonly conn: HostConnection,
    private readonly fetchImpl: typeof fetch = fetch
  ) {}

  /** Every torrent on the host by infohash, or null when torlink cannot be read. */
  async status(): Promise<Map<string, TorlinkTorrent> | null> {
    const t = withTimeout(8000);
    try {
      const res = await this.fetchImpl(`${this.conn.http.baseUrl}/downloads`, {
        headers: buildAuthHeaders(this.conn.http),
        signal: t.signal,
        cache: 'no-store',
      });
      if (!res.ok) return null;
      const data = (await res.json()) as {
        downloads?: Record<string, unknown>[];
        seeds?: Record<string, unknown>[];
      };
      const map = new Map<string, TorlinkTorrent>();
      for (const d of Array.isArray(data.downloads) ? data.downloads : []) {
        if (typeof d.id !== 'string') continue;
        const progress = typeof d.progress === 'number' ? Math.max(0, Math.min(100, d.progress)) : 0;
        map.set(d.id.toLowerCase(), {
          infohash: d.id.toLowerCase(),
          name: cleanName(d.name),
          status: typeof d.status === 'string' ? d.status : 'downloading',
          progress,
          peers: typeof d.peers === 'number' ? d.peers : 0,
          speed: typeof d.speed === 'number' ? d.speed : 0,
          complete: false,
        });
      }
      for (const s of Array.isArray(data.seeds) ? data.seeds : []) {
        if (typeof s.id !== 'string') continue;
        map.set(s.id.toLowerCase(), {
          infohash: s.id.toLowerCase(),
          name: cleanName(s.name),
          status: typeof s.status === 'string' ? s.status : 'seeding',
          progress: 100,
          peers: typeof s.peers === 'number' ? s.peers : 0,
          speed: 0,
          complete: true,
          ...(typeof s.uploaded === 'number' && s.uploaded >= 0 ? { uploaded: s.uploaded } : {}),
          ...(typeof s.seedTimeMs === 'number'
            ? { seedTimeMs: s.seedTimeMs, seedUntil: typeof s.seedUntil === 'number' ? s.seedUntil : null }
            : {}),
        });
      }
      return map;
    } catch {
      return null;
    } finally {
      t.done();
    }
  }

  /**
   * POST /add. Pass the magnet through torlinkMagnet first: torlink 1.11 refuses some valid params.
   * `seedTimeSeconds` is this torrent's own seed limit (see the note at the top); without it
   * the daemon's default applies. `duplicate` says the host already had the torrent, in which
   * case the seed time was NOT applied.
   */
  async add(
    magnet: string,
    options: { seedTimeSeconds?: number } = {}
  ): Promise<{ ok: boolean; message: string; duplicate?: boolean }> {
    const t = withTimeout(15000);
    try {
      const seedTime = seedTimeField(options.seedTimeSeconds);
      const res = await this.fetchImpl(`${this.conn.http.baseUrl}/add`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...buildAuthHeaders(this.conn.http) },
        body: JSON.stringify(seedTime === undefined ? { magnet } : { magnet, seedTime }),
        signal: t.signal,
      });
      if (!res.ok) return { ok: false, message: `The seedbox answered ${res.status}` };
      const body = (await res.json().catch(() => null)) as { outcome?: unknown } | null;
      return { ok: true, message: 'added', duplicate: body?.outcome === 'duplicate' };
    } catch {
      return { ok: false, message: 'The seedbox could not be reached' };
    } finally {
      t.done();
    }
  }

  /**
   * pause | resume | delete ... ; a 404 (already gone) counts as done.
   * `seed-time` sets this torrent's own seed limit to `seedTimeSeconds`, or clears it (back
   * to the daemon's default) when none is given. `start-seed` seeds a finished torrent again
   * after its limit stopped it.
   */
  async control(
    infohash: string,
    action: TorlinkAction,
    options: { seedTimeSeconds?: number; forever?: boolean } = {}
  ): Promise<boolean> {
    const t = withTimeout(8000);
    try {
      const body: Record<string, unknown> = { id: infohash, action };
      // An empty string is how torlink is told to drop a torrent's own limit.
      if (action === 'seed-time') body.seedTime = options.forever ? SEED_FOREVER : (seedTimeField(options.seedTimeSeconds) ?? '');
      const res = await this.fetchImpl(`${this.conn.http.baseUrl}/control`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...buildAuthHeaders(this.conn.http) },
        body: JSON.stringify(body),
        signal: t.signal,
      });
      return res.ok || res.status === 404;
    } catch {
      return false;
    } finally {
      t.done();
    }
  }

  /**
   * Every file under a torrent's top entry with sizes, or null when the file server
   * cannot answer. A single-file torrent is one entry with path ''.
   */
  async tree(name: string): Promise<SizedTree | null> {
    const top = buildSeedboxFileUrl(this.conn.files.baseUrl, name);
    if (!top) return null;
    const headers = filesAuthHeaders(this.conn.files);
    const t = withTimeout(8000);
    let head: Response;
    try {
      head = await this.fetchImpl(top, { method: 'HEAD', headers, signal: t.signal, cache: 'no-store' });
    } catch {
      return null;
    } finally {
      t.done();
    }
    if (!head.ok) return null;
    // torlink's file server marks files (and only files) with Accept-Ranges: bytes.
    if ((head.headers.get('accept-ranges') ?? '').toLowerCase() === 'bytes') {
      const size = Number(head.headers.get('content-length') ?? 0);
      return { files: [{ path: '', size }], totalBytes: size, truncated: false };
    }
    const out: SizedTree = { files: [], totalBytes: 0, truncated: false };
    const ok = await this.walk(name, '', 0, out);
    return ok ? out : null;
  }

  private async walk(top: string, rel: string, depth: number, out: SizedTree): Promise<boolean> {
    if (depth > MAX_DEPTH || out.files.length >= MAX_ENTRIES) {
      out.truncated = true;
      return true;
    }
    const url = buildSeedboxDirUrl(this.conn.files.baseUrl, rel ? `${top}/${rel}` : top);
    if (!url) return false;
    const t = withTimeout(8000);
    let entries: { name?: unknown; type?: unknown; size?: unknown }[];
    try {
      const res = await this.fetchImpl(url, {
        headers: filesAuthHeaders(this.conn.files),
        signal: t.signal,
        cache: 'no-store',
      });
      if (!res.ok) return false;
      const json = (await res.json()) as { entries?: unknown };
      if (!Array.isArray(json.entries)) return false;
      entries = json.entries as typeof entries;
    } catch {
      return false;
    } finally {
      t.done();
    }
    for (const e of entries) {
      const name = typeof e.name === 'string' ? e.name : '';
      if (!name || name.includes('/')) continue;
      const childRel = rel ? `${rel}/${name}` : name;
      if (e.type === 'dir') {
        if (!(await this.walk(top, childRel, depth + 1, out))) return false;
      } else if (typeof e.size === 'number') {
        if (out.files.length >= MAX_ENTRIES) {
          out.truncated = true;
          return true;
        }
        out.files.push({ path: childRel, size: e.size });
        out.totalBytes += e.size;
      }
    }
    return true;
  }

  /**
   * The upload API (@profullstack/torlink 1.13.1): the one way bytes reach a host
   * other than from a swarm. A torrent made a minute ago in somebody's browser has no
   * swarm, so the host is handed the .torrent, then the files, then told to add the
   * torrent over them: it checks every piece against what is on its disk and seeds.
   *
   *   POST /upload {torrent}                 register (again is fine); the listing below
   *   PUT  /upload/<hash>/<index>?offset=n   bytes of one file, never past a hole
   *   POST /upload/<hash>/finish {seedTime?} add it over the files; 409 while any is short
   *
   * A daemon older than that answers 404 to all of it, which is reported as such.
   */
  async uploadOpen(torrentBase64: string): Promise<UploadAnswer<UploadListing>> {
    return this.uploadCall('/upload', { method: 'POST', json: { torrent: torrentBase64 }, timeoutMs: 20000 }, (body) =>
      toListing(body)
    );
  }

  /**
   * POST /add with the .torrent itself instead of a magnet, so the host starts from the
   * metadata and only has to find the data. `forever` gives the torrent a seed limit of
   * zero, which torlink reads as "never stop". `duplicate` means the host already had it,
   * in which case the limit was NOT applied (set it with `control`).
   */
  async addTorrent(
    torrentBase64: string,
    options: { seedTimeSeconds?: number; forever?: boolean } = {}
  ): Promise<{ ok: boolean; message: string; duplicate?: boolean }> {
    const seedTime = options.forever ? SEED_FOREVER : seedTimeField(options.seedTimeSeconds);
    const answer = await this.uploadCall(
      '/add',
      { method: 'POST', json: seedTime === undefined ? { torrent: torrentBase64 } : { torrent: torrentBase64, seedTime }, timeoutMs: 20000 },
      (body) => ({ outcome: typeof body.outcome === 'string' ? body.outcome : 'added' })
    );
    if (!answer.ok) return { ok: false, message: answer.status === 0 ? 'The seedbox could not be reached' : `The seedbox answered ${answer.status}` };
    return { ok: true, message: 'added', duplicate: answer.value.outcome === 'duplicate' };
  }

  /**
   * GET /network: the port the daemon takes peers on, and how many peers have connected IN
   * since it started. Zero incoming on a box that has been seeding a while usually means a
   * firewall in front of it: it can still serve peers it dials, but nobody can dial it.
   */
  async network(): Promise<{ online: boolean; peerPort: number | null; incoming: number } | null> {
    const t = withTimeout(6000);
    try {
      const res = await this.fetchImpl(`${this.conn.http.baseUrl}/network`, { headers: buildAuthHeaders(this.conn.http), signal: t.signal, cache: 'no-store' });
      if (!res.ok) return null;
      const body = (await res.json()) as Record<string, unknown>;
      return {
        online: body.online !== false,
        peerPort: typeof body.peerPort === 'number' ? body.peerPort : null,
        incoming: typeof body.incoming === 'number' ? body.incoming : 0,
      };
    } catch {
      return null;
    } finally {
      t.done();
    }
  }

  /** Where a registered upload stands; 404 when the host does not know the torrent (or is too old to). */
  async uploadStatus(infohash: string): Promise<UploadAnswer<UploadListing>> {
    return this.uploadCall(`/upload/${infohash}`, { method: 'GET', timeoutMs: 8000 }, (body) => toListing(body));
  }

  /**
   * Forget an upload that was never added and delete what was sent of it. The host
   * refuses (409) while the torrent is in its queue: that copy is `control delete`'s.
   * True when nothing of it is left either way.
   */
  async uploadDiscard(infohash: string): Promise<boolean> {
    const answer = await this.uploadCall(`/upload/${infohash}`, { method: 'DELETE', timeoutMs: 15000 }, () => ({}));
    return answer.ok || answer.status === 404;
  }

  /** Write `bytes` at `offset` of file `index`. On a refusal `have` says how much of the file the host holds. */
  async uploadPut(infohash: string, index: number, offset: number, bytes: ArrayBuffer): Promise<UploadAnswer<{ have: number }>> {
    return this.uploadCall(
      `/upload/${infohash}/${index}?offset=${offset}`,
      { method: 'PUT', bytes, timeoutMs: 120000 },
      (body) => (typeof body.have === 'number' ? { have: body.have } : null)
    );
  }

  /** Add the torrent over the uploaded files. `outcome` is `added`, or `duplicate` when the host had already finished it. */
  async uploadFinish(
    infohash: string,
    options: { seedTimeSeconds?: number; forever?: boolean } = {}
  ): Promise<UploadAnswer<{ outcome: string }>> {
    const seedTime = options.forever ? SEED_FOREVER : seedTimeField(options.seedTimeSeconds);
    return this.uploadCall(
      `/upload/${infohash}/finish`,
      { method: 'POST', json: seedTime === undefined ? {} : { seedTime }, timeoutMs: 30000 },
      (body) => ({ outcome: typeof body.outcome === 'string' ? body.outcome : 'added' })
    );
  }

  private async uploadCall<T>(
    path: string,
    request: { method: 'GET' | 'POST' | 'PUT' | 'DELETE'; json?: unknown; bytes?: ArrayBuffer; timeoutMs: number },
    read: (body: Record<string, unknown>) => T | null
  ): Promise<UploadAnswer<T>> {
    const t = withTimeout(request.timeoutMs);
    const hasBody = request.method === 'POST' || request.method === 'PUT';
    try {
      const res = await this.fetchImpl(`${this.conn.http.baseUrl}${path}`, {
        method: request.method,
        headers: {
          ...(hasBody ? { 'Content-Type': request.bytes ? 'application/octet-stream' : 'application/json' } : {}),
          ...buildAuthHeaders(this.conn.http),
        },
        ...(hasBody ? { body: request.bytes ?? JSON.stringify(request.json ?? {}) } : {}),
        signal: t.signal,
        cache: 'no-store',
      });
      const body = ((await res.json().catch(() => null)) ?? {}) as Record<string, unknown>;
      if (!res.ok) {
        return {
          ok: false,
          status: res.status,
          error: typeof body.error === 'string' ? body.error : `the seedbox answered ${res.status}`,
          ...(typeof body.have === 'number' ? { have: body.have } : {}),
        };
      }
      const value = read(body);
      return value === null ? { ok: false, status: 502, error: 'the seedbox answered with something unreadable' } : { ok: true, value };
    } catch {
      return { ok: false, status: 0, error: 'the seedbox could not be reached' };
    } finally {
      t.done();
    }
  }

  /** Fetch one file (or a Range of it) under a torrent's top entry. */
  async fetchFile(
    fullPath: string,
    opts: { method: 'GET' | 'HEAD'; range?: string | null; signal?: AbortSignal }
  ): Promise<Response | null> {
    const url = buildSeedboxFileUrl(this.conn.files.baseUrl, fullPath);
    if (!url) return null;
    const headers: Record<string, string> = { ...filesAuthHeaders(this.conn.files) };
    if (opts.range) headers.Range = opts.range;
    return this.fetchImpl(url, { method: opts.method, headers, signal: opts.signal, redirect: 'error' });
  }
}
