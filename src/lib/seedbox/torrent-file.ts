/**
 * Reading an uploaded .torrent, without a bencode dependency.
 *
 * The Seedboxes page lets you hand torlink a torrent you already have, which
 * means the server has to answer two questions about a file a browser uploaded:
 * what is its infohash, and what should it be called. Both live in the
 * bencoded `info` dictionary.
 *
 * A parser is not needed for that. Bencode is four shapes and every one of them
 * says where it ends, so finding the span of one key's value is a scan rather
 * than a decode -- and a scan is what the infohash requires anyway. It is a
 * SHA-1 over the ORIGINAL bytes of that dictionary, so decoding and re-encoding
 * would change the hash the moment a client wrote a key in an order or a form
 * we did not reproduce, and produce a magnet for a torrent that does not exist.
 */

import { createHash } from 'node:crypto';

/** A .torrent is metadata, not payload: even a huge one stays in low megabytes. */
export const MAX_TORRENT_BYTES = 16 * 1024 * 1024;

const DICT = 0x64; // 'd'
const LIST = 0x6c; // 'l'
const INT = 0x69; // 'i'
const END = 0x65; // 'e'
const COLON = 0x3a; // ':'

/** The end offset of the bencoded value starting at `at`. */
export function spanEnd(buf: Buffer, at: number): number {
  const byte = buf[at];
  if (byte === undefined) throw new Error('truncated torrent');

  if (byte === INT) {
    const end = buf.indexOf(END, at + 1);
    if (end === -1) throw new Error('truncated torrent');
    return end + 1;
  }

  if (byte === LIST || byte === DICT) {
    let cursor = at + 1;
    while (buf[cursor] !== END) {
      if (cursor >= buf.length) throw new Error('truncated torrent');
      cursor = spanEnd(buf, cursor);
    }
    return cursor + 1;
  }

  const colon = buf.indexOf(COLON, at);
  if (colon === -1) throw new Error('truncated torrent');
  const length = Number(buf.toString('ascii', at, colon));
  if (!Number.isInteger(length) || length < 0) throw new Error('not a torrent');
  return colon + 1 + length;
}

/** Walk a bencoded dictionary, yielding each key with its value's span. */
function* entries(buf: Buffer, from = 0): Generator<{ key: string; start: number; end: number }> {
  if (buf[from] !== DICT) throw new Error('not a torrent');
  let cursor = from + 1;
  while (cursor < buf.length && buf[cursor] !== END) {
    const keyEnd = spanEnd(buf, cursor);
    const colon = buf.indexOf(COLON, cursor);
    const key = buf.toString('utf8', colon + 1, keyEnd);
    const end = spanEnd(buf, keyEnd);
    yield { key, start: keyEnd, end };
    cursor = end;
  }
}

/** A bencoded string's contents, given the span of the whole value. */
function stringAt(buf: Buffer, start: number, end: number): string {
  const colon = buf.indexOf(COLON, start);
  if (colon === -1 || colon >= end) return '';
  return buf.toString('utf8', colon + 1, end);
}

/**
 * Whether a url-list value is a usable webseed. Torrents in the wild carry
 * blanks, host-relative junk, and links to another .torrent file here; only an
 * absolute http(s) URL to the bytes fetches.
 */
export function isWebseed(url: string): boolean {
  return /^https?:\/\/[^/]+\//i.test(url) && !/\.torrent(\?.*)?$/i.test(url);
}

export interface TorrentSummary {
  infoHash: string;
  name: string;
  trackers: string[];
  /** BEP 19 webseeds (`url-list`): plain HTTP sources for the same bytes. */
  webseeds?: string[];
}

/**
 * The infohash, name and announce list of an uploaded .torrent, or null.
 *
 * Null rather than a throw: this runs on a file a person picked in a file
 * dialog, where "that is not a torrent" is an ordinary thing to have happened
 * and deserves a 400 with a sentence, not a stack trace.
 */
export function readTorrent(bytes: Buffer): TorrentSummary | null {
  if (bytes.length === 0 || bytes.length > MAX_TORRENT_BYTES) return null;
  try {
    let infoHash: string | null = null;
    let name = '';
    const trackers: string[] = [];
    const webseeds: string[] = [];

    for (const { key, start, end } of entries(bytes)) {
      if (key === 'info') {
        infoHash = createHash('sha1').update(bytes.subarray(start, end)).digest('hex');
        for (const inner of entries(bytes, start)) {
          if (inner.key === 'name') name = stringAt(bytes, inner.start, inner.end);
        }
      } else if (key === 'announce') {
        const url = stringAt(bytes, start, end);
        if (url) trackers.push(url);
      } else if (key === 'url-list') {
        // One URL as a string, or a list of them.
        if (bytes[start] === LIST) {
          for (let inner = start + 1; bytes[inner] !== END && inner < end; ) {
            const urlEnd = spanEnd(bytes, inner);
            webseeds.push(stringAt(bytes, inner, urlEnd));
            inner = urlEnd;
          }
        } else {
          webseeds.push(stringAt(bytes, start, end));
        }
      } else if (key === 'announce-list') {
        // A list of lists (tiers). Only the strings inside matter here.
        for (let cursor = start + 1; bytes[cursor] !== END && cursor < end; ) {
          const tierEnd = spanEnd(bytes, cursor);
          for (let inner = cursor + 1; bytes[inner] !== END && inner < tierEnd; ) {
            const urlEnd = spanEnd(bytes, inner);
            const url = stringAt(bytes, inner, urlEnd);
            if (url) trackers.push(url);
            inner = urlEnd;
          }
          cursor = tierEnd;
        }
      }
    }

    if (!infoHash) return null;
    const seeds = [...new Set(webseeds.filter(isWebseed))];
    return { infoHash, name: name || infoHash, trackers: [...new Set(trackers)], ...(seeds.length ? { webseeds: seeds } : {}) };
  } catch {
    return null;
  }
}

/** A bencoded integer's value, given where it starts, or null when it is not a whole number. */
function intAt(buf: Buffer, start: number, end: number): number | null {
  if (buf[start] !== INT) return null;
  const value = Number(buf.toString('ascii', start + 1, end - 1));
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** Sum every file length under a BEP 52 `file tree`: a leaf is the dictionary under the empty key. */
function treeBytes(buf: Buffer, from: number): number | null {
  let total = 0;
  for (const { key, start } of entries(buf, from)) {
    if (buf[start] !== DICT) return null;
    if (key === '') {
      for (const leaf of entries(buf, start)) {
        if (leaf.key !== 'length') continue;
        const length = intAt(buf, leaf.start, leaf.end);
        if (length === null) return null;
        total += length;
      }
    } else {
      const inner = treeBytes(buf, start);
      if (inner === null) return null;
      total += inner;
    }
  }
  return total;
}

/**
 * The exact payload size a .torrent describes, in bytes, or null.
 *
 * The same scan as `readTorrent`, for the one number it does not return: a
 * single-file torrent's `length`, the sum of `files[].length`, or for a v2-only
 * torrent the lengths in its `file tree`. Hiring a seeder is priced per byte,
 * and this is the only place the size is a fact rather than somebody's word.
 */
export function torrentSizeBytes(bytes: Buffer): number | null {
  if (bytes.length === 0 || bytes.length > MAX_TORRENT_BYTES) return null;
  try {
    for (const { key, start } of entries(bytes)) {
      if (key !== 'info') continue;
      let single: number | null = null;
      let listed: number | null = null;
      let tree: number | null = null;
      for (const inner of entries(bytes, start)) {
        if (inner.key === 'length') single = intAt(bytes, inner.start, inner.end);
        else if (inner.key === 'files' && bytes[inner.start] === LIST) {
          listed = 0;
          for (let cursor = inner.start + 1; bytes[cursor] !== END && cursor < inner.end; ) {
            const fileEnd = spanEnd(bytes, cursor);
            for (const field of entries(bytes, cursor)) {
              if (field.key !== 'length') continue;
              const length = intAt(bytes, field.start, field.end);
              if (length === null) return null;
              listed += length;
            }
            cursor = fileEnd;
          }
        } else if (inner.key === 'file tree' && bytes[inner.start] === DICT) {
          tree = treeBytes(bytes, inner.start);
        }
      }
      // A hybrid torrent carries both forms for the same files; the v1 one wins.
      const size = single ?? listed ?? tree;
      return size !== null && size > 0 ? size : null;
    }
    return null;
  } catch {
    return null;
  }
}

/** A magnet URI for a torrent we just read, carrying its own announce list. */
export function magnetFor({ infoHash, name, trackers, webseeds = [] }: TorrentSummary): string {
  const parts = [`magnet:?xt=urn:btih:${infoHash}`];
  if (name) parts.push(`dn=${encodeURIComponent(name)}`);
  // The torrent's own trackers have to survive into the magnet: a torrent that
  // is not on the public DHT sits at zero peers forever without them, and on a
  // private tracker the passkey that makes an announce work lives in that URL.
  for (const tracker of trackers) parts.push(`tr=${encodeURIComponent(tracker)}`);
  // Webseeds likewise: a torrent whose swarm is dead still downloads at HTTP speed from them.
  for (const seed of webseeds) parts.push(`ws=${encodeURIComponent(seed)}`);
  return parts.join('&');
}

/** One file of a torrent: its path from the download folder down (the torrent's own name first), and its size. */
export interface TorrentFileEntry {
  path: string;
  length: number;
}

export interface TorrentFileList {
  name: string;
  pieceLength: number;
  totalBytes: number;
  files: TorrentFileEntry[];
}

/**
 * The files a v1 .torrent lists, in its own order, or null.
 *
 * `readTorrent` answers "which torrent is this"; listing it in the index needs
 * "what is in it", and for a torrent made here a minute ago nobody but the
 * .torrent can say: there is no swarm to ask. The same scan, one level deeper.
 * A file's path is `name/segment/...` (just `name` for a single-file torrent),
 * which is how a client lays it out on disk and how the index stores it.
 */
export function torrentFileList(bytes: Buffer): TorrentFileList | null {
  if (bytes.length === 0 || bytes.length > MAX_TORRENT_BYTES) return null;
  try {
    for (const { key, start } of entries(bytes)) {
      if (key !== 'info') continue;
      let name = '';
      let pieceLength: number | null = null;
      let single: number | null = null;
      const listed: { segments: string[]; length: number }[] = [];
      let hasFiles = false;
      for (const inner of entries(bytes, start)) {
        if (inner.key === 'name') name = stringAt(bytes, inner.start, inner.end);
        else if (inner.key === 'piece length') pieceLength = intAt(bytes, inner.start, inner.end);
        else if (inner.key === 'length') single = intAt(bytes, inner.start, inner.end);
        else if (inner.key === 'files' && bytes[inner.start] === LIST) {
          hasFiles = true;
          for (let cursor = inner.start + 1; bytes[cursor] !== END && cursor < inner.end; ) {
            const fileEnd = spanEnd(bytes, cursor);
            let length: number | null = null;
            const segments: string[] = [];
            for (const field of entries(bytes, cursor)) {
              if (field.key === 'length') length = intAt(bytes, field.start, field.end);
              else if (field.key === 'path' && bytes[field.start] === LIST) {
                for (let at = field.start + 1; bytes[at] !== END && at < field.end; ) {
                  const segmentEnd = spanEnd(bytes, at);
                  segments.push(stringAt(bytes, at, segmentEnd));
                  at = segmentEnd;
                }
              }
            }
            if (length === null || segments.length === 0) return null;
            listed.push({ segments, length });
            cursor = fileEnd;
          }
        }
      }
      if (!name || pieceLength === null || pieceLength <= 0) return null;
      const files = hasFiles
        ? listed.map((file) => ({ path: [name, ...file.segments].join('/'), length: file.length }))
        : single !== null
          ? [{ path: name, length: single }]
          : [];
      if (files.length === 0) return null;
      return { name, pieceLength, totalBytes: files.reduce((total, file) => total + file.length, 0), files };
    }
    return null;
  } catch {
    return null;
  }
}
