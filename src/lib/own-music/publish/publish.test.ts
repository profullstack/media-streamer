import { execFileSync } from 'node:child_process';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTorrent } from '@/lib/torrent-create/create';
import { checkedUrl, fetchFile, isPublicAddress } from './fetch-file';
import { buildFolder, fileName, newUpload, PublishError, readInput, seed, sniff, titleFromFile } from './index';

const ACCOUNT = '00000000-0000-4000-8000-000000000001';
const file = (name: string) => ({ download_url: `https://files.example/${name}`, file_id: 'file_1', file_name: name });
const good = { artist: 'Cold Harbour', title: 'First Light', i_own_this: true, songs: [file('01 - Dawn.mp3'), file('02_Dusk (1).mp3')] };

describe('what the tool is asked for', () => {
  it('reads attachments, in order, with titles from the file names', () => {
    const input = readInput(good);
    expect(input.songs.map((song) => song.title)).toEqual(['Dawn', 'Dusk']);
    expect(input.songs[0]?.source).toEqual({ url: 'https://files.example/01 - Dawn.mp3' });
    expect(readInput({ ...good, song_titles: ['A', 'B'] }).songs.map((song) => song.title)).toEqual(['A', 'B']);
  });
  it('refuses without ownership, songs, or matching titles', () => {
    expect(() => readInput({ ...good, i_own_this: 'true' })).toThrow(/own this music/);
    expect(() => readInput({ ...good, songs: [] })).toThrow(/Attach the audio/);
    expect(() => readInput({ ...good, song_titles: ['one'] })).toThrow(/2 songs but 1/);
    expect(() => readInput({ ...good, songs: [], song_urls: ['https://suno.com/song/abc'] })).toThrow(/Download the file from Suno/);
  });
  it('makes names that are safe as files', () => {
    expect(fileName('AC/DC: "Live"?')).toBe('AC-DC Live');
    expect(fileName('../..')).toBe('-');
    expect(titleFromFile('a%zz.mp3')).toBe('a%zz');
  });
  it('knows a file by its bytes', () => {
    const bytes = (text: string) => Uint8Array.from(text, (c) => c.charCodeAt(0));
    expect(sniff(bytes('ID3\u0004............'))).toBe('mp3');
    expect(sniff(bytes('RIFF....WAVEfmt '))).toBe('wav');
    expect(sniff(bytes('<!doctype html>.'))).toBeNull();
    expect(sniff(bytes('#EXTM3U\nhttp://x'))).toBeNull();
  });
});

describe('fetching a link', () => {
  it('goes to public addresses only', async () => {
    for (const no of ['127.0.0.1', '10.1.2.3', '100.100.1.1', '169.254.169.254', '172.17.0.1', '192.168.1.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '2002:7f00:1::']) {
      expect(isPublicAddress(no), no).toBe(false);
    }
    expect(isPublicAddress('1.1.1.1')).toBe(true);
    expect(isPublicAddress('2606:4700::1111')).toBe(true);
    for (const no of ['http://example.com/a.mp3', 'file:///etc/passwd', 'https://u:p@example.com/a', 'https://127.0.0.1/a', 'https://[::1]/a', 'https://2130706433/a']) {
      expect(() => checkedUrl(no), no).toThrow();
    }
    // A name that resolves to this machine is refused at the connection.
    await expect(fetchFile('https://localhost/a.mp3', join(tmpdir(), 'never'), 10)).rejects.toThrow(/public server/);
  });
});

describe('building and seeding', () => {
  let dir = '';
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  async function songUpload(): Promise<string> {
    const { id, path } = await newUpload(ACCOUNT);
    await writeFile(path, execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=2', '-metadata', 'artist=suno_user_123', '-f', 'mp3', 'pipe:1']));
    return id;
  }

  it('tags the band as the artist and numbers the songs', async () => {
    dir = await mkdtemp(join(tmpdir(), 'publish-test-'));
    const input = readInput({ ...good, songs: [], song_urls: [await songUpload(), await songUpload()], song_titles: ['Dawn', 'Dusk'] });
    const files = await buildFolder(dir, input, ACCOUNT, async () => undefined);
    expect(files.map((one) => one.path[0])).toEqual(['01 - Dawn.mp3', '02 - Dusk.mp3', 'License.txt']);
    const tags = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format_tags=artist,title,track', '-of', 'csv=p=0', join(dir, 'song-1.mp3')]).toString();
    expect(tags).toContain('Cold Harbour');
    expect(tags).not.toContain('suno_user_123');
  });

  it('takes no other account’s upload and nothing that is not audio', async () => {
    dir = await mkdtemp(join(tmpdir(), 'publish-test-'));
    const input = readInput({ ...good, songs: [], song_urls: [await songUpload()] });
    await expect(buildFolder(dir, input, '00000000-0000-4000-8000-000000000002', async () => undefined)).rejects.toThrow(/upload is gone/);
    await expect(buildFolder(dir, readInput({ ...good, songs: [], song_urls: ['upload:../../etc/passwd'] }), ACCOUNT, async () => undefined)).rejects.toThrow(/does not exist/);
    const { id, path } = await newUpload(ACCOUNT);
    await writeFile(path, 'ID3 but really a page');
    await expect(buildFolder(dir, readInput({ ...good, songs: [], song_urls: [id] }), ACCOUNT, async () => undefined)).rejects.toThrow(/not an audio file/);
    expect((await readdir(dir)).length).toBeGreaterThan(0);
  });

  it('moves on to the next box, and lists nothing until one has checked it', async () => {
    const files = [{ path: ['01 - Dawn.mp3'], file: new Blob([new Uint8Array(300_000)]) }, { path: ['License.txt'], file: new Blob(['x']) }];
    const torrent = await createTorrent(files, { name: 'Cold Harbour - First Light (2026)' });
    const box = (id: string, kind: 'pool' | 'own') => ({ id, label: id, kind, seedboxId: null, http: {} as never });
    const asked: string[] = [];
    const wanted = torrent.files.map((one, index) => ({ index, path: `${torrent.name}/${one.path.join('/')}`, length: one.length, have: 0 }));
    let checks = 0;
    const service = {
      targetsFor: async () => [box('mine', 'own'), box('full', 'pool'), box('vienna', 'pool')],
      open: async (_a: string, _t: unknown, id: unknown) => {
        asked.push(String(id));
        if (id === 'full') throw new Error('no room');
        return { targetId: String(id), view: { files: wanted } as never };
      },
      putChunk: vi.fn(async (_a: string, _b: string, _h: string, _i: number, offset: number, bytes: ArrayBuffer) => ({ ok: true as const, have: offset + bytes.byteLength })),
      finish: async () => ({ state: 'checking' }) as never,
      view: async () => ({ state: (checks += 1) > 2 ? 'seeding' : 'checking' }) as never,
    };
    await expect(seed(ACCOUNT, torrent, files, async () => undefined, service, async () => undefined)).resolves.toBe('vienna');
    expect(asked).toEqual(['full', 'vienna']);
    expect(service.putChunk).toHaveBeenCalledTimes(2);
    await expect(seed(ACCOUNT, torrent, files, async () => undefined, { ...service, view: async () => ({ state: 'checking' }) as never }, async () => undefined)).rejects.toBeInstanceOf(PublishError);
  });
});
