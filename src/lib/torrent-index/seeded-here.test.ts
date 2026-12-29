/**
 * Indexing a torrent our seedboxes hold, from the .torrent alone. The torrent is
 * made the way the browser makes it; the database is stood in for by fakes.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/supabase', () => ({ createServerClient: () => ({}), getServerClient: () => ({}) }));

import { torrentFileList } from '@/lib/seedbox/torrent-file';
import { createTorrent, toBase64 } from '@/lib/torrent-create/create';
import { indexSeededTorrent, pieceSpans, type IndexDeps } from './seeded-here';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const NOW = new Date('2026-12-29T23:00:00.000Z');

async function album() {
  return createTorrent(
    [
      { path: ['01.flac'], file: new Blob([new Uint8Array(40).fill(1)]) },
      { path: ['art', 'cover.jpg'], file: new Blob([new Uint8Array(25).fill(2)]) },
      { path: ['notes.txt'], file: new Blob([]) },
    ],
    { name: 'my-album', pieceLength: 16, trackers: ['http://tracker.test/announce'] }
  );
}

function fakes(existing: { files: number } | null = null) {
  const calls: string[] = [];
  let stored: unknown = null;
  let metadata: unknown = null;
  let marked: Date | null = null;
  const deps: IndexDeps = {
    ingest: vi.fn(async (magnet: string, accountId: string | null) => {
      calls.push(`ingest:${accountId}`);
      return { success: true, torrentId: 'row-1', infohash: /btih:([0-9a-f]{40})/.exec(magnet)?.[1], isDuplicate: existing !== null };
    }) as unknown as IndexDeps['ingest'],
    storeFiles: vi.fn(async (_id: string, files: unknown) => {
      calls.push('files');
      stored = files;
      return { success: true };
    }) as unknown as IndexDeps['storeFiles'],
    setMetadata: vi.fn(async (_id: string, value: unknown) => {
      calls.push('metadata');
      metadata = value;
      return { success: true };
    }) as unknown as IndexDeps['setMetadata'],
    setStatus: vi.fn(async (_id: string, status: string) => {
      calls.push(`status:${status}`);
      return { success: true };
    }) as unknown as IndexDeps['setStatus'],
    countFiles: async () => existing?.files ?? 0,
    markSeeded: async (_id, at) => {
      calls.push('seeded');
      marked = at;
    },
    now: () => NOW,
  };
  return { deps, calls, read: () => ({ stored, metadata, marked }) };
}

describe('torrentFileList', () => {
  it('reads the files of a multi-file torrent, each under the torrent name', async () => {
    const made = await album();
    expect(torrentFileList(Buffer.from(made.torrent))).toEqual({
      name: 'my-album',
      pieceLength: 16,
      totalBytes: 65,
      files: [
        { path: 'my-album/01.flac', length: 40 },
        { path: 'my-album/art/cover.jpg', length: 25 },
        { path: 'my-album/notes.txt', length: 0 },
      ],
    });
  });

  it('reads a single-file torrent as one file called by its name', async () => {
    const made = await createTorrent([{ path: ['talk.mp3'], file: new Blob([new Uint8Array(70_000)]) }], { name: 'talk.mp3' });
    const list = torrentFileList(Buffer.from(made.torrent));
    expect(list?.files).toEqual([{ path: 'talk.mp3', length: 70_000 }]);
    expect(list?.pieceLength).toBe(made.pieceLength);
  });

  it('answers null for what is not a torrent', () => {
    expect(torrentFileList(Buffer.from('not a torrent'))).toBeNull();
    expect(torrentFileList(Buffer.alloc(0))).toBeNull();
    expect(torrentFileList(Buffer.from('d4:infod4:name1:xee'))).toBeNull();
  });
});

describe('pieceSpans', () => {
  it('says which pieces each file touches, across file boundaries', () => {
    expect(
      pieceSpans(
        [
          { path: 'a', length: 40 },
          { path: 'b', length: 25 },
          { path: 'empty', length: 0 },
        ],
        16
      )
    ).toEqual([
      { path: 'a', length: 40, pieceStart: 0, pieceEnd: 2 },
      { path: 'b', length: 25, pieceStart: 2, pieceEnd: 4 },
      { path: 'empty', length: 0, pieceStart: 4, pieceEnd: 4 },
    ]);
  });
});

describe('indexSeededTorrent', () => {
  it('writes a new torrent to the index complete, with no swarm asked, and marks it seeded here', async () => {
    const made = await album();
    const f = fakes();
    const result = await indexSeededTorrent({ torrentBase64: toBase64(made.torrent), accountId: ACCOUNT }, f.deps);
    expect(result).toEqual({ torrentId: 'row-1', infohash: made.infoHash, created: true });
    expect(f.calls).toEqual([`ingest:${ACCOUNT}`, 'files', 'metadata', 'status:ready', 'seeded']);
    expect(f.read().metadata).toEqual({ totalSize: 65, fileCount: 3, pieceLength: 16 });
    expect((f.read().stored as { path: string }[]).map((file) => file.path)).toEqual(['my-album/01.flac', 'my-album/art/cover.jpg', 'my-album/notes.txt']);
    expect(f.read().marked).toEqual(NOW);
    // The magnet the index keeps carries the torrent's own trackers.
    expect(vi.mocked(f.deps.ingest).mock.calls[0]?.[0]).toContain('tr=http%3A%2F%2Ftracker.test%2Fannounce');
  });

  it('leaves the files of a torrent the index already has, and still marks it', async () => {
    const made = await album();
    const f = fakes({ files: 3 });
    const result = await indexSeededTorrent({ torrentBase64: toBase64(made.torrent), accountId: null }, f.deps);
    expect(result.created).toBe(false);
    expect(f.calls).toEqual(['ingest:null', 'seeded']);
  });

  it('fills in a row that was pasted as a magnet and never got its files', async () => {
    const made = await album();
    const f = fakes({ files: 0 });
    await indexSeededTorrent({ torrentBase64: toBase64(made.torrent), accountId: null }, f.deps);
    expect(f.calls).toEqual(['ingest:null', 'files', 'metadata', 'status:ready', 'seeded']);
  });

  it('refuses what cannot be read', async () => {
    await expect(indexSeededTorrent({ torrentBase64: 'bm90IGEgdG9ycmVudA==', accountId: null }, fakes().deps)).rejects.toThrow('could not be read');
  });
});
