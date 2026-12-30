/**
 * Publish a release of our own music: files in, a torrent our seedboxes seed for good and
 * a row on /free-music out. What the MCP server at /mcp and the command line call.
 *
 * Anthony, 2026-12-30: "just publish to our own seedboxes and index our infohashes for
 * now", from ChatGPT, with songs made in Suno.
 *
 * It takes minutes (fetch, tag, hash, upload, the box's own check), longer than a chat
 * client waits, so `startRelease` answers at once with an id and the work goes on here;
 * `releaseStatus` says where it is. The heavy half already existed: src/lib/seedbox/own-seed
 * uploads to one pool box, hands the .torrent to the others, puts it in the index as seeded
 * here and records it to be kept.
 *
 * A row in own_music_torrents is the statement "this is ours to give away"
 * (supabase/migrations/20261230060000_own_music.sql). So only an admin may publish, they
 * say so on every call, and nothing is listed before a box has checked every piece.
 */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { openAsBlob } from 'node:fs';
import { mkdir, mkdtemp, open, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { SupabaseClient } from '@supabase/supabase-js';

import { ownSeed, MAX_CHUNK_BYTES, CHUNK_BYTES, type OwnSeedService } from '@/lib/seedbox/own-seed';
import { DEFAULT_MAGNET_TRACKERS } from '@/lib/seedbox/magnet-input';
import { createServerClient } from '@/lib/supabase';
import { createTorrent, toBase64, type CreatedTorrent, type SourceFile } from '@/lib/torrent-create/create';
import { fetchFile, FetchFileError } from './fetch-file';
import { MUSIC_LICENSE } from '../license';

const run = promisify(execFile);

export const MAX_SONGS = 40;
export const MAX_SONG_BYTES = 200 * 1024 * 1024;
export const MAX_RELEASE_BYTES = 1024 * 1024 * 1024;
const MAX_COVER_BYTES = 15 * 1024 * 1024;
/** A release still "working" after this was cut off by a restart. */
const STALE_MS = 45 * 60_000;

export class PublishError extends Error {}

/** Where one file comes from: a link, or an upload made to /mcp/files. */
export type FileSource = { url: string } | { upload: string };

export interface ReleaseInput {
  artist: string;
  title: string;
  year: string;
  genre: string | null;
  songs: { title: string; source: FileSource }[];
  cover: FileSource | null;
}

export interface Release {
  id: string;
  artist: string;
  title: string;
  songs: number;
  status: 'working' | 'live' | 'failed';
  step: string;
  error: string | null;
  infohash: string | null;
  createdAt: string;
}

function db(): SupabaseClient {
  return createServerClient() as unknown as SupabaseClient;
}

const text = (value: unknown, max: number): string =>
  typeof value === 'string' ? value.normalize('NFC').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max).trim() : '';

/** A name a folder can have on every system: the characters Windows refuses are swapped, not dropped silently. */
export function fileName(value: string): string {
  return value.replace(/[/\\|]/g, '-').replace(/[:*?"<>]/g, '').replace(/\s+/g, ' ').replace(/^[. ]+|[. ]+$/g, '').slice(0, 120).trim() || 'Untitled';
}

function source(value: unknown): FileSource | null {
  if (typeof value === 'string') return value.startsWith('upload:') ? { upload: value } : { url: value };
  const link = (value as { download_url?: unknown } | null)?.download_url;
  return typeof link === 'string' ? { url: link } : null;
}

/** "03 - Cold Harbour (1).mp3" -> "Cold Harbour". For songs nobody titled. */
export function titleFromFile(name: string): string {
  return text(name.split('/').pop()?.replace(/\.[a-z0-9]{2,4}$/i, '').replace(/^\d{1,3}\s*[-._)]\s*/, '').replace(/_+/g, ' ').replace(/\s*\(\d+\)$/, ''), 120);
}

function linkName(link: string): string {
  const last = link.split(/[?#]/)[0] ?? '';
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}

/** The tool's arguments, checked. Throws a PublishError a person can act on. */
export function readInput(raw: Record<string, unknown>): ReleaseInput {
  const artist = text(raw.artist, 100);
  const title = text(raw.title, 120);
  if (!artist) throw new PublishError('Say the artist or band name.');
  if (!title) throw new PublishError('Say the title of the album or single.');
  if (raw.i_own_this !== true) {
    throw new PublishError('Confirm with the person that they own this music and may give it away (for Suno: made on a paid plan and downloaded from their own account), then set i_own_this to true.');
  }
  const files = [...(Array.isArray(raw.songs) ? raw.songs : []), ...(Array.isArray(raw.song_urls) ? raw.song_urls : [])];
  if (!files.length) throw new PublishError('Attach the audio files (MP3, WAV, FLAC, M4A or OGG), or give https links to them. A suno.com page is not a file: download the song from Suno first.');
  if (files.length > MAX_SONGS) throw new PublishError(`At most ${MAX_SONGS} songs in one release.`);
  const titles = Array.isArray(raw.song_titles) ? raw.song_titles : [];
  if (titles.length && titles.length !== files.length) throw new PublishError(`${files.length} songs but ${titles.length} titles: give one title per song, in the same order.`);
  const songs = files.map((file, at) => {
    const from = source(file);
    if (!from) throw new PublishError(`Song ${at + 1} is not a file or a link.`);
    if ('url' in from && /^https?:\/\/([\w-]+\.)*suno\.(com|ai)\//i.test(from.url)) {
      throw new PublishError('Suno does not let other sites fetch its songs. Download the file from Suno and attach it here.');
    }
    const given = (file as { file_name?: unknown } | null)?.file_name;
    const named = text(titles[at], 120) || titleFromFile(typeof given === 'string' ? given : 'url' in from ? linkName(from.url) : '');
    return { title: named || (files.length === 1 ? title : `Track ${at + 1}`), source: from };
  });
  const year = text(String(raw.year ?? ''), 4);
  return { artist, title, year: /^(19|20)\d\d$/.test(year) ? year : String(new Date().getUTCFullYear()), genre: text(raw.genre, 60) || null, songs, cover: source(raw.cover ?? raw.cover_url) };
}

/** What the first bytes say a file is. The name and the declared type are the sender's word. */
export function sniff(head: Uint8Array): string | null {
  const ascii = (from: number, to: number): string => String.fromCharCode(...head.subarray(from, to));
  if (ascii(0, 3) === 'ID3' || (head[0] === 0xff && ((head[1] ?? 0) & 0xe6) === 0xe2)) return 'mp3';
  if (ascii(0, 4) === 'fLaC') return 'flac';
  if (ascii(0, 4) === 'OggS') return 'ogg';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WAVE') return 'wav';
  if (ascii(4, 8) === 'ftyp' && !/avif|heic|mif1/.test(ascii(8, 12))) return 'm4a';
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'jpg';
  if (ascii(0, 8) === '\u0089PNG\r\n\u001a\n') return 'png';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'webp';
  return null;
}
const AUDIO = new Set(['mp3', 'flac', 'ogg', 'wav', 'm4a']);
const IMAGE = new Set(['jpg', 'png', 'webp']);

async function kindOf(path: string): Promise<string | null> {
  const file = await open(path);
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(16), 0, 16, 0);
    return sniff(buffer.subarray(0, bytesRead));
  } finally {
    await file.close();
  }
}

// ── uploads from the command line ─────────────────────────────────────────

const UPLOADS = join(tmpdir(), 'music-uploads');
const UPLOAD_ID = /^upload:[0-9a-f-]{36}$/;

const uploadPath = (accountId: string, id: string): string => join(UPLOADS, accountId, id.slice('upload:'.length));

/** Where a new upload goes. Files nobody published within two hours are cleared first. */
export async function newUpload(accountId: string): Promise<{ id: string; path: string }> {
  const dir = join(UPLOADS, accountId);
  await mkdir(dir, { recursive: true });
  let held = 0;
  for (const name of await readdir(dir)) {
    const info = await stat(join(dir, name)).catch(() => null);
    if (info && Date.now() - info.mtimeMs > 2 * 3600_000) await rm(join(dir, name), { force: true });
    else held += info?.size ?? 0;
  }
  if (held > 2 * MAX_RELEASE_BYTES) throw new PublishError('Too many files are waiting: publish or wait for the earlier ones.');
  const id = `upload:${randomUUID()}`;
  return { id, path: uploadPath(accountId, id) };
}

async function bring(from: FileSource, to: string, accountId: string, max: number): Promise<void> {
  if ('url' in from) {
    await fetchFile(from.url, to, max);
    return;
  }
  if (!UPLOAD_ID.test(from.upload)) throw new PublishError('That upload does not exist.');
  // Under the caller's own folder: another account's upload id finds nothing.
  await rename(uploadPath(accountId, from.upload), to).catch(() => {
    throw new PublishError('That upload is gone: send the file again.');
  });
}

// ── building the folder ───────────────────────────────────────────────────

/** Suno writes the account name as the artist. The band is the artist (house rule), so the tags say so. */
async function tag(path: string, kind: string, tags: Record<string, string>): Promise<void> {
  if (kind === 'wav') return;
  const out = `${path}.tagged.${kind}`;
  const meta = Object.entries(tags).flatMap(([key, value]) => ['-metadata', `${key}=${value}`]);
  try {
    // Only a file on this disk may be opened, whatever the audio says about itself.
    await run('ffmpeg', ['-v', 'error', '-y', '-protocol_whitelist', 'file', '-i', path, '-map', '0', '-c', 'copy', ...(kind === 'mp3' ? ['-id3v2_version', '3'] : []), ...meta, out], { timeout: 120_000 });
    await rename(out, path);
  } catch {
    await rm(out, { force: true }); // Untagged is still the song.
  }
}

async function playable(path: string): Promise<boolean> {
  try {
    const { stdout } = await run('ffprobe', ['-v', 'error', '-protocol_whitelist', 'file', '-select_streams', 'a:0', '-show_entries', 'stream=codec_type:format=duration', '-of', 'csv=p=0', path], { timeout: 60_000 });
    return stdout.includes('audio') && Number(/([\d.]+)\s*$/.exec(stdout.trim())?.[1] ?? 0) >= 1;
  } catch {
    return false;
  }
}

export async function buildFolder(dir: string, input: ReleaseInput, accountId: string, say: (step: string) => Promise<void>): Promise<SourceFile[]> {
  const files: SourceFile[] = [];
  const width = Math.max(2, String(input.songs.length).length);
  let total = 0;
  for (const [at, song] of input.songs.entries()) {
    await say(`fetching song ${at + 1} of ${input.songs.length}`);
    const raw = join(dir, `song-${at}`);
    await bring(song.source, raw, accountId, MAX_SONG_BYTES).catch((error: unknown) => {
      if (error instanceof FetchFileError || error instanceof PublishError) throw new PublishError(`Song ${at + 1} (${song.title}): ${error.message}`);
      throw new PublishError(`Song ${at + 1} (${song.title}) could not be fetched. Attachment links expire after a few minutes: attach it again.`);
    });
    const kind = await kindOf(raw);
    if (!kind || !AUDIO.has(kind) || !(await playable(raw))) throw new PublishError(`Song ${at + 1} (${song.title}) is not an audio file we can read.`);
    const path = `${raw}.${kind}`;
    await rename(raw, path);
    await tag(path, kind, { title: song.title, artist: input.artist, album_artist: input.artist, album: input.title, track: `${at + 1}/${input.songs.length}`, date: input.year, publisher: 'Profullstack, Inc.', ...(input.genre ? { genre: input.genre } : {}) });
    total += (await stat(path)).size;
    if (total > MAX_RELEASE_BYTES) throw new PublishError('That release is over 1 GB: split it.');
    files.push({ path: [`${String(at + 1).padStart(width, '0')} - ${fileName(song.title)}.${kind}`], file: await openAsBlob(path) });
  }
  if (input.cover) {
    const raw = join(dir, 'cover');
    await bring(input.cover, raw, accountId, MAX_COVER_BYTES).catch((error: unknown) => {
      throw new PublishError(`The cover: ${error instanceof FetchFileError || error instanceof PublishError ? error.message : 'could not be fetched'}`);
    });
    const kind = await kindOf(raw);
    if (!kind || !IMAGE.has(kind)) throw new PublishError('The cover is not a JPG, PNG or WebP picture.');
    files.push({ path: [`cover.${kind}`], file: await openAsBlob(raw) });
  }
  const note = join(dir, 'license');
  await writeFile(note, `${input.artist} - ${input.title} (${input.year})\n\n${MUSIC_LICENSE.text}\n${MUSIC_LICENSE.url}\nLicense a song for a project: ${MUSIC_LICENSE.commercialUrl}\n`);
  files.push({ path: ['License.txt'], file: await openAsBlob(note) });
  return files;
}

// ── seeding ───────────────────────────────────────────────────────────────

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Upload to the first pool box that takes it; own-seed hands it to the others. Returns once a box has checked every piece. */
export async function seed(
  accountId: string,
  torrent: CreatedTorrent,
  files: SourceFile[],
  say: (step: string) => Promise<void>,
  service: Pick<OwnSeedService, 'targetsFor' | 'open' | 'putChunk' | 'finish' | 'view'> = ownSeed(),
  wait = pause
): Promise<string> {
  const base64 = toBase64(torrent.torrent);
  const boxes = (await service.targetsFor(accountId)).filter((box) => box.kind === 'pool');
  if (!boxes.length) throw new PublishError('None of our seedboxes is available right now. Try again in a few minutes.');
  let last = 'no seedbox answered';
  for (const box of boxes) {
    try {
      await say(`uploading to ${box.label}`);
      const { view } = await service.open(accountId, base64, box.id);
      for (const wanted of view.files) {
        const mine = files.find((one) => wanted.path === one.path.join('/') || wanted.path === `${torrent.name}/${one.path.join('/')}`);
        if (!mine) throw new Error(`the box asked for ${wanted.path}`);
        let have = wanted.have;
        for (let tries = 0; have < wanted.length; ) {
          const bytes = await mine.file.slice(have, have + Math.min(CHUNK_BYTES, MAX_CHUNK_BYTES)).arrayBuffer();
          const sent = await service.putChunk(accountId, box.id, torrent.infoHash, wanted.index, have, bytes);
          if (sent.ok) {
            have = sent.have;
            tries = 0;
          } else if (sent.have !== undefined && (tries += 1) < 5) have = sent.have;
          else throw new Error(sent.error);
        }
      }
      await say(`${box.label} is checking it`);
      let state = (await service.finish(accountId, box.id, torrent.infoHash, base64)).state;
      for (let i = 0; state !== 'seeding' && i < 90; i += 1) {
        await wait(2000);
        state = (await service.view(accountId, box.id, torrent.infoHash)).state;
      }
      if (state !== 'seeding') throw new Error('the check did not finish');
      return box.label;
    } catch (error) {
      last = error instanceof Error ? error.message : 'unknown';
      console.error(`[publish] ${box.label} did not take ${torrent.infoHash}: ${last}`);
    }
  }
  throw new PublishError(`No seedbox took it (${last}). Nothing was listed.`);
}

// ── the job ───────────────────────────────────────────────────────────────

async function work(id: string, accountId: string, input: ReleaseInput): Promise<void> {
  const patch = async (row: Record<string, unknown>): Promise<void> => {
    await db().from('music_releases').update({ ...row, updated_at: new Date().toISOString() }).eq('id', id);
  };
  const say = (step: string): Promise<void> => patch({ step });
  const dir = await mkdtemp(join(tmpdir(), 'music-release-'));
  try {
    const files = await buildFolder(dir, input, accountId, say);
    await say('making the torrent');
    const name = fileName(`${input.artist} - ${input.title} (${input.year})`);
    const torrent = await createTorrent(files, { name, trackers: DEFAULT_MAGNET_TRACKERS, createdBy: 'bittorrented.com' });
    await seed(accountId, torrent, files, say);
    const { data: indexed } = await db().from('bt_torrents').select('id').eq('infohash', torrent.infoHash).maybeSingle();
    const { error } = await db().from('own_music_torrents').upsert(
      {
        infohash: torrent.infoHash, torrent_id: (indexed as { id: string } | null)?.id ?? null, name, kind: 'album', artist: input.artist, album: input.title,
        year: input.year, genre: input.genre, songs: input.songs.length, albums: 1, size_bytes: torrent.totalBytes, magnet: torrent.magnet, torrent_b64: toBase64(torrent.torrent),
      },
      { onConflict: 'infohash' }
    );
    if (error) throw new Error(`it is seeding, but could not be listed: ${error.message}`);
    await patch({ status: 'live', step: 'live', infohash: torrent.infoHash });
  } catch (error) {
    if (!(error instanceof PublishError)) console.error('[publish] failed:', error instanceof Error ? error.message : error);
    await patch({ status: 'failed', step: 'stopped', error: error instanceof PublishError ? error.message : 'Something went wrong on our side. Nothing new is on the page; try again.' });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const COLUMNS = 'id, artist, title, songs, status, step, error, infohash, created_at, updated_at';

function toRelease(row: Record<string, unknown>): Release {
  const stale = row.status === 'working' && Date.now() - Date.parse(String(row.updated_at)) > STALE_MS;
  return {
    id: String(row.id), artist: String(row.artist), title: String(row.title), songs: Number(row.songs),
    status: stale ? 'failed' : (row.status as Release['status']), step: String(row.step),
    error: stale ? 'It was cut off by a restart of the site. Publish it again.' : ((row.error as string | null) ?? null),
    infohash: (row.infohash as string | null) ?? null, createdAt: String(row.created_at),
  };
}

export async function startRelease(accountId: string, input: ReleaseInput): Promise<Release> {
  const like = (value: string): string => value.replace(/[\\%_]/g, '\\$&');
  const { data: listed } = await db().from('own_music_torrents').select('infohash').eq('kind', 'album').ilike('artist', like(input.artist)).ilike('album', like(input.title)).limit(1);
  if (listed?.length) throw new PublishError(`${input.artist} - ${input.title} is already on /free-music. Use another title.`);
  await db().from('music_releases').update({ status: 'failed', step: 'stopped', error: 'cut off by a restart' }).eq('status', 'working').lt('updated_at', new Date(Date.now() - STALE_MS).toISOString());
  const { data, error } = await db().from('music_releases').insert({ account_id: accountId, artist: input.artist, title: input.title, songs: input.songs.length }).select(COLUMNS).single();
  if (error?.code === '23505') throw new PublishError('That release is being published right now. Ask for its status.');
  if (error || !data) throw new Error(error?.message ?? 'no row');
  const release = toRelease(data as Record<string, unknown>);
  void work(release.id, accountId, input);
  return release;
}

export async function listReleases(accountId: string, id?: string): Promise<Release[]> {
  let query = db().from('music_releases').select(COLUMNS).eq('account_id', accountId).order('created_at', { ascending: false }).limit(20);
  if (id) query = query.eq('id', id);
  const { data, error } = await query;
  if (error) throw new Error(error.message);
  return ((data ?? []) as Record<string, unknown>[]).map(toRelease);
}
