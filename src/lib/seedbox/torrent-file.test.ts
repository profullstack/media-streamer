import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';

import { magnetFor, readTorrent, spanEnd, torrentSizeBytes } from './torrent-file';

/* A minimal bencoder, so the fixtures read as structure rather than as hex. */
const bstr = (s: string): string => `${Buffer.byteLength(s)}:${s}`;

const INFO = `d6:lengthi12e4:name${bstr('thing.txt')}12:piece lengthi16384ee`;
const TORRENT = Buffer.from(
  `d8:announce${bstr('udp://one.test:1337/announce')}13:announce-listll${bstr('udp://one.test:1337/announce')}el${bstr('wss://two.test')}ee4:info${INFO}5:extra${bstr('after')}e`,
  'utf8'
);

describe('spanEnd', () => {
  it('finds the end of each bencoded shape', () => {
    expect(spanEnd(Buffer.from('i42e'), 0)).toBe(4);
    expect(spanEnd(Buffer.from('4:spam'), 0)).toBe(6);
    expect(spanEnd(Buffer.from('l4:spami1ee'), 0)).toBe(11);
    expect(spanEnd(Buffer.from('d3:onei1ee'), 0)).toBe(10);
  });
});

describe('readTorrent', () => {
  /*
   * The assertion the infohash depends on.
   *
   * It is a SHA-1 over the ORIGINAL bytes of the info dictionary, so the span
   * has to stop exactly at its end. Take one byte too many or too few and the
   * hash is for a torrent that does not exist -- a magnet that looks perfectly
   * well-formed and finds nobody, which is the worst way for this to fail.
   */
  it('hashes the info dictionary verbatim, and nothing after it', () => {
    const expected = createHash('sha1').update(Buffer.from(INFO, 'utf8')).digest('hex');
    expect(readTorrent(TORRENT)?.infoHash).toBe(expected);
  });

  it('reads the name from inside the info dictionary', () => {
    expect(readTorrent(TORRENT)?.name).toBe('thing.txt');
  });

  /*
   * Trackers have to survive: a torrent that is not on the public DHT sits at
   * zero peers forever without them, and on a private tracker the passkey that
   * makes an announce work at all lives inside that URL.
   */
  it('collects announce and every tier of announce-list, without duplicates', () => {
    const trackers = readTorrent(TORRENT)?.trackers ?? [];
    expect(trackers).toContain('udp://one.test:1337/announce');
    expect(trackers).toContain('wss://two.test');
    // `announce` repeats the first tier of `announce-list` in most torrents.
    expect(trackers.filter((t) => t === 'udp://one.test:1337/announce')).toHaveLength(1);
  });

  it('reads webseeds from url-list, keeping only absolute http(s) URLs', () => {
    // The shape Academic Torrents serves for Internet Archive items, blanks and host-relative junk included.
    const list = `l${bstr('https://archive.org/download/')}${bstr('')}${bstr('/27/items/')}${bstr('http://ia1.us.archive.org/27/items/')}e`;
    const withList = Buffer.from(`d4:info${INFO}8:url-list${list}e`, 'utf8');
    expect(readTorrent(withList)?.webseeds).toEqual(['https://archive.org/download/', 'http://ia1.us.archive.org/27/items/']);
    const single = Buffer.from(`d4:info${INFO}8:url-list${bstr('https://mirror.test/')}e`, 'utf8');
    expect(readTorrent(single)?.webseeds).toEqual(['https://mirror.test/']);
    expect(readTorrent(TORRENT)?.webseeds).toBeUndefined();
    // Some uploaders put the archive's own .torrent link here; a client cannot fetch bytes from it.
    const bogus = Buffer.from(`d4:info${INFO}8:url-list${bstr('https://archive.org/download/x/x_archive.torrent')}e`, 'utf8');
    expect(readTorrent(bogus)?.webseeds).toBeUndefined();
  });

  /*
   * Null, not a throw: this runs on a file somebody picked in a file dialog,
   * where "that is not a torrent" is an ordinary thing to have happened and
   * deserves a sentence rather than a stack trace.
   */
  it('returns null for anything that is not a torrent', () => {
    expect(readTorrent(Buffer.from('hello world'))).toBeNull();
    expect(readTorrent(Buffer.alloc(0))).toBeNull();
    expect(readTorrent(Buffer.from('d8:announce'))).toBeNull();
  });

  it('refuses a file too large to be metadata', () => {
    expect(readTorrent(Buffer.alloc(17 * 1024 * 1024, 0x64))).toBeNull();
  });
});

/*
 * Hiring a seeder is priced per byte, and a .torrent is the one place the size
 * is a fact instead of somebody's word.
 */
describe('torrentSizeBytes', () => {
  const wrap = (info: string): Buffer => Buffer.from(`d4:info${info}e`, 'utf8');

  it('reads a single file torrent', () => {
    expect(torrentSizeBytes(TORRENT)).toBe(12);
  });

  it('adds up every file of a multi-file torrent', () => {
    const files = `l` + `d6:lengthi700e4:pathl${bstr('a.bin')}ee` + `d6:lengthi300e4:pathl${bstr('sub')}${bstr('b.bin')}ee` + `e`;
    expect(torrentSizeBytes(wrap(`d5:files${files}4:name${bstr('set')}12:piece lengthi16384ee`))).toBe(1000);
  });

  it('reads past 4 GB without losing a byte', () => {
    expect(torrentSizeBytes(wrap(`d6:lengthi123456789012345e4:name${bstr('big')}e`))).toBe(123456789012345);
  });

  it('walks a v2 file tree when there is no v1 length', () => {
    const leaf = (bytes: number): string => `d0:d6:lengthi${bytes}eee`;
    const tree = `d${bstr('a.bin')}${leaf(40)}${bstr('dir')}d${bstr('b.bin')}${leaf(2)}ee`;
    expect(torrentSizeBytes(wrap(`d9:file tree${tree}12:meta versioni2e4:name${bstr('v2')}e`))).toBe(42);
  });

  it('answers null when the size cannot be read, never a guess', () => {
    expect(torrentSizeBytes(Buffer.from('hello world'))).toBeNull();
    expect(torrentSizeBytes(Buffer.alloc(0))).toBeNull();
    expect(torrentSizeBytes(wrap(`d4:name${bstr('nothing')}e`))).toBeNull();
    expect(torrentSizeBytes(wrap(`d6:length${bstr('twelve')}4:name${bstr('x')}e`))).toBeNull();
    expect(torrentSizeBytes(wrap(`d6:lengthi-5e4:name${bstr('x')}e`))).toBeNull();
  });
});

describe('magnetFor', () => {
  it('carries the hash, the name and every tracker', () => {
    const magnet = magnetFor({ infoHash: 'a'.repeat(40), name: 'my thing', trackers: ['udp://a'] });
    expect(magnet).toContain(`xt=urn:btih:${'a'.repeat(40)}`);
    expect(magnet).toContain('dn=my%20thing');
    // Encoded, or the tracker's own ? and & would be read as magnet parameters.
    expect(magnet).toContain(encodeURIComponent('udp://a'));
  });

  it('carries webseeds as ws= so a dead swarm still downloads over HTTP', () => {
    const magnet = magnetFor({ infoHash: 'a'.repeat(40), name: 'x', trackers: [], webseeds: ['https://archive.org/download/'] });
    expect(magnet).toContain(`ws=${encodeURIComponent('https://archive.org/download/')}`);
  });
});
