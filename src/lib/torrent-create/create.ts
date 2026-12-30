/**
 * Making a torrent out of files on the member's own device, in the browser.
 *
 * Everything else on the site starts from a torrent somebody else made. This
 * is the other direction (Anthony, 2026-12-29: "we need a way to generate a
 * torrent by selecting files from local drive"): the files are read where they
 * are, hashed a piece at a time, and what comes out is the .torrent and its
 * magnet. Nothing is uploaded to make it. The bytes only leave the device
 * later, when the member asks one of our seedboxes to seed them
 * (src/lib/openswarm/uploads).
 *
 * The .torrent is not an extra here. A magnet is only the hash of the `info`
 * dictionary built below; a client holding just the magnet asks the swarm for
 * that dictionary, and the swarm of a torrent made a second ago is nobody. So
 * the seedbox is handed these bytes, and everyone after that can use the magnet.
 *
 * It takes Blobs and path segments instead of DOM Files so the tests can run
 * it under Node, and it is written without Buffer for the same reason in the
 * other direction.
 */
import { bencode, concatBytes, type Bencodable } from './bencode';

export const MIN_PIECE_LENGTH = 256 * 1024;
export const MAX_PIECE_LENGTH = 32 * 1024 * 1024;
/** Pieces go past this only when the .torrent would otherwise be too big to hand over (from about 390 GB). */
const USUAL_MAX_PIECE_LENGTH = 16 * 1024 * 1024;
const MANY_PIECES = 25_000;
/** Aim for at most this many pieces: 20 bytes each, it keeps the .torrent small. */
const TARGET_PIECES = 2000;
/** A torrent of more files than this is not one a person picked by hand. */
export const MAX_FILES = 5000;
/**
 * The seedbox takes a .torrent inside a JSON body capped at 1 MiB, base64
 * included, so a torrent meant for one of ours has to stay under this.
 */
export const MAX_CREATED_TORRENT_BYTES = 700 * 1024;

/** Files an operating system leaves in a folder, which nobody means to share. */
const JUNK = new Set(['.ds_store', 'thumbs.db', 'desktop.ini']);

export interface SourceFile {
  /** Path inside the torrent, one segment per folder. A single-file torrent has one file and ignores it. */
  path: string[];
  file: Blob;
}

export interface CreateOptions {
  /** The torrent's name: the top folder of a multi-file torrent, or the file name of a single one. */
  name: string;
  trackers?: readonly string[];
  /** Force a piece length (a power of two). Chosen from the size when left out. */
  pieceLength?: number;
  /** Seconds since 1970. Left out of the torrent when not given, so the same files always give the same bytes. */
  creationDate?: number;
  createdBy?: string;
  onProgress?: (hashedBytes: number, totalBytes: number) => void;
  signal?: AbortSignal;
}

export interface CreatedTorrent {
  /** The .torrent file. */
  torrent: Uint8Array;
  infoHash: string;
  magnet: string;
  name: string;
  totalBytes: number;
  pieceLength: number;
  pieceCount: number;
  /** The files in the order the torrent lists them, with each file's path under the torrent's own name. */
  files: { path: string[]; length: number }[];
}

export class TorrentCreateError extends Error {}

/** A piece length that keeps the piece count near TARGET_PIECES, between the two limits. */
export function pieceLengthFor(totalBytes: number): number {
  let length = MIN_PIECE_LENGTH;
  while (length < USUAL_MAX_PIECE_LENGTH && totalBytes / length > TARGET_PIECES) length *= 2;
  while (length < MAX_PIECE_LENGTH && totalBytes / length > MANY_PIECES) length *= 2;
  return length;
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function sha1(bytes: Uint8Array): Promise<Uint8Array> {
  // A copy-free view is fine: digest reads the range it is given.
  return new Uint8Array(await crypto.subtle.digest('SHA-1', bytes as unknown as ArrayBuffer));
}

/** One path segment a torrent may carry: a real name, not a way out of the folder. */
export function safeSegment(segment: string): boolean {
  return segment.length > 0 && segment.length <= 255 && segment !== '.' && segment !== '..' && !/[/\\\0]/.test(segment);
}

export function isJunk(path: string[]): boolean {
  return JUNK.has((path[path.length - 1] ?? '').toLowerCase());
}

/** The magnet for a torrent: its hash, its name, and where to find its swarm. */
export function magnetOf(infoHash: string, name: string, trackers: readonly string[]): string {
  const parts = [`magnet:?xt=urn:btih:${infoHash}`, `dn=${encodeURIComponent(name)}`];
  for (const tracker of trackers) parts.push(`tr=${encodeURIComponent(tracker)}`);
  return parts.join('&');
}

/**
 * Hash the files and build the torrent.
 *
 * One file and no folder makes a single-file torrent named after the file;
 * anything else makes a multi-file torrent whose top folder is `name`. Files
 * are listed in path order whatever order they were picked in, so the same
 * selection always gives the same infohash.
 */
export async function createTorrent(sources: SourceFile[], options: CreateOptions): Promise<CreatedTorrent> {
  const name = options.name.trim();
  if (!safeSegment(name)) throw new TorrentCreateError('Give the torrent a name without slashes');

  const picked = sources.filter((source) => !isJunk(source.path));
  if (picked.length === 0) throw new TorrentCreateError('Choose at least one file');
  if (picked.length > MAX_FILES) throw new TorrentCreateError(`That is more than ${MAX_FILES} files; pick a smaller folder`);

  const single = picked.length === 1 && (picked[0] as SourceFile).path.length <= 1;
  for (const source of picked) {
    if (!single && (source.path.length === 0 || !source.path.every(safeSegment))) {
      throw new TorrentCreateError(`"${source.path.join('/')}" is not a name a torrent can carry`);
    }
  }
  const ordered = single
    ? picked
    : [...picked].sort((a, b) => {
        const left = a.path.join('/');
        const right = b.path.join('/');
        return left < right ? -1 : left > right ? 1 : 0;
      });
  for (let i = 1; i < ordered.length; i += 1) {
    if ((ordered[i] as SourceFile).path.join('/') === (ordered[i - 1] as SourceFile).path.join('/')) {
      throw new TorrentCreateError(`Two files are both called "${(ordered[i] as SourceFile).path.join('/')}"`);
    }
  }

  const totalBytes = ordered.reduce((total, source) => total + source.file.size, 0);
  if (totalBytes <= 0) throw new TorrentCreateError('Those files are empty');
  const pieceLength = options.pieceLength ?? pieceLengthFor(totalBytes);

  // Pieces run across file boundaries: the torrent is one long byte string cut
  // every `pieceLength` bytes, and the files are just where it happens to be kept.
  const hashes: Uint8Array[] = [];
  const piece = new Uint8Array(pieceLength);
  let filled = 0;
  let hashed = 0;
  for (const source of ordered) {
    for (let offset = 0; offset < source.file.size; ) {
      if (options.signal?.aborted) throw new TorrentCreateError('Stopped');
      const take = Math.min(pieceLength - filled, source.file.size - offset);
      piece.set(new Uint8Array(await source.file.slice(offset, offset + take).arrayBuffer()), filled);
      filled += take;
      offset += take;
      hashed += take;
      if (filled === pieceLength) {
        hashes.push(await sha1(piece));
        filled = 0;
      }
      options.onProgress?.(hashed, totalBytes);
    }
  }
  if (filled > 0) hashes.push(await sha1(piece.subarray(0, filled)));

  const info: { [key: string]: Bencodable } = single
    ? { length: totalBytes, name, 'piece length': pieceLength, pieces: concatBytes(hashes) }
    : {
        files: ordered.map((source) => ({ length: source.file.size, path: source.path })),
        name,
        'piece length': pieceLength,
        pieces: concatBytes(hashes),
      };

  const trackers = [...new Set(options.trackers ?? [])];
  const meta: { [key: string]: Bencodable } = { info };
  if (trackers.length > 0) {
    meta.announce = trackers[0] as string;
    // One tracker per tier: every one of them is tried, none is a fallback for another.
    meta['announce-list'] = trackers.map((tracker) => [tracker]);
  }
  if (options.createdBy) meta['created by'] = options.createdBy;
  if (options.creationDate !== undefined) meta['creation date'] = Math.floor(options.creationDate);

  const torrent = bencode(meta);
  if (torrent.length > MAX_CREATED_TORRENT_BYTES) {
    throw new TorrentCreateError('That makes a torrent too large for our seedboxes to be handed: pick fewer files');
  }
  const infoHash = hex(await sha1(bencode(info)));
  return {
    torrent,
    infoHash,
    magnet: magnetOf(infoHash, name, trackers),
    name,
    totalBytes,
    pieceLength,
    pieceCount: hashes.length,
    files: ordered.map((source) => ({ path: single ? [] : source.path, length: source.file.size })),
  };
}

/** Bytes as base64, in steps small enough not to overflow the call stack on a large torrent. */
export function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let at = 0; at < bytes.length; at += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  }
  return btoa(binary);
}
