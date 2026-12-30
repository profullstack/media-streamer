/**
 * The torrent maker is checked against bytes written out by hand and hashed
 * with node:crypto, not against itself: an encoder that sorted keys wrongly
 * would agree with its own infohash and with no other client's.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { readTorrent, torrentSizeBytes } from '@/lib/seedbox/torrent-file';
import { bencode } from './bencode';
import { createTorrent, pieceLengthFor, toBase64, TorrentCreateError, MIN_PIECE_LENGTH, MAX_PIECE_LENGTH, MAX_CREATED_TORRENT_BYTES } from './create';
import { matchFiles, sourcesFrom, type Picked } from './select';

const sha1 = (data: Buffer): Buffer => createHash('sha1').update(data).digest();
const blob = (data: Buffer): Blob => new Blob([new Uint8Array(data)]);

describe('bencode', () => {
  it('writes the four shapes', () => {
    expect(Buffer.from(bencode({ b: 'spam', a: [1, -2], c: new Uint8Array([0, 255]) })).toString('latin1')).toBe(
      'd1:ali1ei-2ee1:b4:spam1:c2:\u0000\u00ffe'
    );
  });

  it('measures strings in bytes and sorts keys as bytes', () => {
    // "é" is two bytes, and sorts after every ASCII key.
    expect(Buffer.from(bencode({ é: 'é', z: 1 })).toString('utf8')).toBe('d1:zi1e2:é2:ée');
  });

  it('refuses a number that is not whole', () => {
    expect(() => bencode(1.5)).toThrow();
  });
});

describe('pieceLengthFor', () => {
  it('stays between the limits and grows with the size', () => {
    expect(pieceLengthFor(1)).toBe(MIN_PIECE_LENGTH);
    expect(pieceLengthFor(700 * 1024 ** 2)).toBe(512 * 1024);
    expect(pieceLengthFor(100 * 1024 ** 3)).toBe(16 * 1024 * 1024);
    // 500 GB: 20 bytes a piece has to leave the .torrent well under what a seedbox accepts.
    expect((500 * 1024 ** 3 * 20) / pieceLengthFor(500 * 1024 ** 3)).toBeLessThan(MAX_CREATED_TORRENT_BYTES / 2);
    expect(pieceLengthFor(10 * 1024 ** 4)).toBe(MAX_PIECE_LENGTH);
  });
});

describe('createTorrent', () => {
  it('makes a single-file torrent any client would agree on', async () => {
    const data = Buffer.alloc(40_000, 7);
    data.write('the first bytes');
    const pieceLength = 16_384;
    const made = await createTorrent([{ path: ['notes.txt'], file: blob(data) }], { name: 'notes.txt', pieceLength });

    const pieces = Buffer.concat([sha1(data.subarray(0, 16_384)), sha1(data.subarray(16_384, 32_768)), sha1(data.subarray(32_768))]);
    const info = Buffer.concat([
      Buffer.from(`d6:lengthi40000e4:name9:notes.txt12:piece lengthi16384e6:pieces60:`),
      pieces,
      Buffer.from('e'),
    ]);
    expect(made.infoHash).toBe(sha1(info).toString('hex'));
    expect(Buffer.from(made.torrent).equals(Buffer.concat([Buffer.from('d4:info'), info, Buffer.from('e')]))).toBe(true);
    expect(made.pieceCount).toBe(3);
    expect(made.files).toEqual([{ path: [], length: 40_000 }]);
    expect(made.magnet).toBe(`magnet:?xt=urn:btih:${made.infoHash}&dn=notes.txt`);
  });

  it('runs pieces across file boundaries and lists files in path order', async () => {
    const a = Buffer.from('aaaaaaaaaa'); // 10 bytes
    const b = Buffer.from('bbbbbbbbbbbbbbb'); // 15 bytes
    const made = await createTorrent(
      [
        { path: ['sub', 'b.bin'], file: blob(b) },
        { path: ['a.bin'], file: blob(a) },
      ],
      { name: 'album', pieceLength: 16, trackers: ['http://t.example/announce', 'udp://u.example:1/announce'] }
    );

    const all = Buffer.concat([a, b]);
    const pieces = Buffer.concat([sha1(all.subarray(0, 16)), sha1(all.subarray(16))]);
    const info = Buffer.concat([
      Buffer.from('d5:filesld6:lengthi10e4:pathl5:a.bineed6:lengthi15e4:pathl3:sub5:b.bineee4:name5:album12:piece lengthi16e6:pieces40:'),
      pieces,
      Buffer.from('e'),
    ]);
    expect(made.infoHash).toBe(sha1(info).toString('hex'));
    expect(made.files.map((file) => file.path.join('/'))).toEqual(['a.bin', 'sub/b.bin']);

    // And the site's own reader, which hashes the original bytes, agrees.
    const read = readTorrent(Buffer.from(made.torrent));
    expect(read?.infoHash).toBe(made.infoHash);
    expect(read?.name).toBe('album');
    expect(read?.trackers).toEqual(['http://t.example/announce', 'udp://u.example:1/announce']);
    expect(torrentSizeBytes(Buffer.from(made.torrent))).toBe(25);
    expect(made.magnet).toContain('tr=http%3A%2F%2Ft.example%2Fannounce');
  });

  it('gives the same infohash whatever order the files were picked in', async () => {
    const files = [
      { path: ['one.txt'], file: blob(Buffer.from('one')) },
      { path: ['two.txt'], file: blob(Buffer.from('two!')) },
    ];
    const forward = await createTorrent(files, { name: 'pair' });
    const backward = await createTorrent([...files].reverse(), { name: 'pair' });
    expect(backward.infoHash).toBe(forward.infoHash);
  });

  it('leaves out what an operating system left behind', async () => {
    const made = await createTorrent(
      [
        { path: ['.DS_Store'], file: blob(Buffer.from('junk')) },
        { path: ['Thumbs.db'], file: blob(Buffer.from('junk')) },
        { path: ['real.txt'], file: blob(Buffer.from('real')) },
        { path: ['also.txt'], file: blob(Buffer.from('also')) },
      ],
      { name: 'folder' }
    );
    expect(made.files.map((file) => file.path.join('/'))).toEqual(['also.txt', 'real.txt']);
  });

  it('refuses names that would leave the folder, empty selections and duplicates', async () => {
    const file = blob(Buffer.from('data'));
    await expect(createTorrent([{ path: ['a'], file }], { name: 'bad/name' })).rejects.toBeInstanceOf(TorrentCreateError);
    await expect(createTorrent([{ path: ['a'], file }], { name: '..' })).rejects.toBeInstanceOf(TorrentCreateError);
    await expect(createTorrent([], { name: 'empty' })).rejects.toBeInstanceOf(TorrentCreateError);
    await expect(
      createTorrent(
        [
          { path: ['..', 'a'], file },
          { path: ['b'], file },
        ],
        { name: 'x' }
      )
    ).rejects.toBeInstanceOf(TorrentCreateError);
    await expect(
      createTorrent(
        [
          { path: ['a'], file },
          { path: ['a'], file },
        ],
        { name: 'x' }
      )
    ).rejects.toBeInstanceOf(TorrentCreateError);
    await expect(createTorrent([{ path: ['a'], file: blob(Buffer.alloc(0)) }], { name: 'a' })).rejects.toBeInstanceOf(TorrentCreateError);
  });

  it('reports progress and stops when asked', async () => {
    const seen: number[] = [];
    await createTorrent([{ path: ['a'], file: blob(Buffer.alloc(100)) }], {
      name: 'a',
      pieceLength: 32,
      onProgress: (done, total) => {
        expect(total).toBe(100);
        seen.push(done);
      },
    });
    expect(seen[seen.length - 1]).toBe(100);

    const stop = new AbortController();
    stop.abort();
    await expect(createTorrent([{ path: ['a'], file: blob(Buffer.alloc(100)) }], { name: 'a', signal: stop.signal })).rejects.toThrow('Stopped');
  });

  it('encodes bytes as base64 the server can read back', () => {
    const bytes = new Uint8Array(100_000).map((_, index) => index % 251);
    expect(Buffer.from(toBase64(bytes), 'base64').equals(Buffer.from(bytes))).toBe(true);
  });
});

const picked = (relativePath: string, size: number): Picked => ({
  file: blob(Buffer.alloc(size)),
  name: relativePath.split('/').pop() as string,
  relativePath,
});

describe('sourcesFrom', () => {
  it('takes a picked folder as the torrent and starts paths below it', () => {
    const selection = sourcesFrom([picked('album/01.flac', 5), picked('album/art/cover.jpg', 3)]);
    expect(selection.suggestedName).toBe('album');
    expect(selection.single).toBe(false);
    expect(selection.sources.map((source) => source.path.join('/'))).toEqual(['01.flac', 'art/cover.jpg']);
    expect(selection.totalBytes).toBe(8);
  });

  it('names a single file after itself, and leaves loose files unnamed', () => {
    expect(sourcesFrom([picked('movie.mkv', 9)])).toMatchObject({ suggestedName: 'movie.mkv', single: true });
    const loose = sourcesFrom([picked('a.txt', 1), picked('b.txt', 2)]);
    expect(loose).toMatchObject({ suggestedName: '', single: false });
    expect(loose.sources.map((source) => source.path.join('/'))).toEqual(['a.txt', 'b.txt']);
  });
});

describe('matchFiles', () => {
  const listed = [
    { index: 0, path: 'album/01.flac', length: 5 },
    { index: 1, path: 'album/art/cover.jpg', length: 3 },
    { index: 2, path: 'album/empty.txt', length: 0 },
  ];

  it('lines a re-picked folder up with the torrent, even under another folder name', () => {
    const again = [picked('renamed/art/cover.jpg', 3), picked('renamed/01.flac', 5)];
    const result = matchFiles(listed, again);
    expect(result.missing).toEqual([]);
    expect(result.matched.get(0)).toBe(again[1]);
    expect(result.matched.get(1)).toBe(again[0]);
    expect(result.matched.has(2)).toBe(false);
  });

  it('matches loose files by name and size, and names what is missing', () => {
    const result = matchFiles(listed, [picked('01.flac', 5), picked('cover.jpg', 4)]);
    expect(result.matched.size).toBe(1);
    expect(result.missing.map((file) => file.path)).toEqual(['album/art/cover.jpg']);
  });

  it('tells two files of the same name and size apart by their folder', () => {
    const twins = [
      { index: 0, path: 'set/a/track.mp3', length: 4 },
      { index: 1, path: 'set/b/track.mp3', length: 4 },
    ];
    const again = [picked('set/b/track.mp3', 4), picked('set/a/track.mp3', 4)];
    const result = matchFiles(twins, again);
    expect(result.matched.get(0)).toBe(again[1]);
    expect(result.matched.get(1)).toBe(again[0]);
  });

  it('accepts the one file of a single-file torrent under a new name', () => {
    const only = [picked('renamed.mkv', 9)];
    expect(matchFiles([{ index: 0, path: 'movie.mkv', length: 9 }], only).matched.get(0)).toBe(only[0]);
    expect(matchFiles([{ index: 0, path: 'movie.mkv', length: 9 }], [picked('other.mkv', 8)]).missing).toHaveLength(1);
  });
});
