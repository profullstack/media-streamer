/**
 * The shared rental host's torlink, spoken to server-side only.
 *
 * torlink (torlnk 1.11) has ONE download directory and no per-torrent path option on
 * POST /add, so per-renter isolation is done here: every torrent is tied to a renter in
 * seedbox_rental_torrents by infohash, every listing is filtered through that table, and
 * files are reached only through our proxy under the name torlink reports for an
 * infohash the renter owns. The API shapes used:
 *
 *   POST /add      { magnet }               -> { ok, outcome: added|duplicate }
 *   POST /control  { id, action }           -> { ok } | 404 (actions: pause, resume, delete, ...)
 *   GET  /downloads                         -> { downloads: [{id,name,status,progress,...}], seeds: [{id,name,status,...}] }
 *   files: GET <dir>/ -> { entries: [{name,type,size}] }; GET/HEAD <file> -> bytes, Accept-Ranges: bytes
 *
 * id is the lowercase hex infohash. A torrent moves from `downloads` to `seeds` when it
 * finishes, so "in seeds" is what complete means. /downloads reports no byte sizes, so a
 * finished torrent is measured on the file server.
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
        });
      }
      return map;
    } catch {
      return null;
    } finally {
      t.done();
    }
  }

  /** POST /add. Pass the magnet through torlinkMagnet first: torlink 1.11 refuses some valid params. */
  async add(magnet: string): Promise<{ ok: boolean; message: string }> {
    const t = withTimeout(15000);
    try {
      const res = await this.fetchImpl(`${this.conn.http.baseUrl}/add`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...buildAuthHeaders(this.conn.http) },
        body: JSON.stringify({ magnet }),
        signal: t.signal,
      });
      if (!res.ok) return { ok: false, message: `The seedbox answered ${res.status}` };
      return { ok: true, message: 'added' };
    } catch {
      return { ok: false, message: 'The seedbox could not be reached' };
    } finally {
      t.done();
    }
  }

  /** pause | resume | delete ... ; a 404 (already gone) counts as done. */
  async control(infohash: string, action: 'pause' | 'resume' | 'delete' | 'remove'): Promise<boolean> {
    const t = withTimeout(8000);
    try {
      const res = await this.fetchImpl(`${this.conn.http.baseUrl}/control`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...buildAuthHeaders(this.conn.http) },
        body: JSON.stringify({ id: infohash, action }),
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
