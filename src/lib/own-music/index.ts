/**
 * Our own music, as torrents anybody may have.
 *
 * Anthony, 2026-12-30: a torrent for every album and a discography for every
 * band we made, "publish it seed it across our fleet and promote it on
 * bittorrented.com". The rest of the site is for members and the index is off
 * (src/lib/legal-mode.ts); this list is the exception because we own the
 * copyright of everything on it. It reads its own table, not the index: a
 * member's upload can never appear here, whatever its row says.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { createServerClient } from '@/lib/supabase';

export interface MusicTorrent {
  infohash: string;
  name: string;
  kind: 'album' | 'discography';
  artist: string;
  album: string | null;
  year: string | null;
  genre: string | null;
  songs: number;
  albums: number;
  sizeBytes: number;
  magnet: string;
}

export interface MusicArtist {
  artist: string;
  genre: string | null;
  songs: number;
  albums: MusicTorrent[];
  discography: MusicTorrent | null;
}

export const ARTISTS_PER_PAGE = 24;

/** own_music_torrents is newer than the generated types. */
function db(): SupabaseClient {
  return createServerClient() as unknown as SupabaseClient;
}

function toTorrent(row: Record<string, unknown>): MusicTorrent {
  const text = (value: unknown): string | null => (typeof value === 'string' && value ? value : null);
  return {
    infohash: String(row.infohash),
    name: String(row.name),
    kind: row.kind === 'discography' ? 'discography' : 'album',
    artist: String(row.artist),
    album: text(row.album),
    year: text(row.year),
    genre: text(row.genre),
    songs: Number(row.songs ?? 0),
    albums: Number(row.albums ?? 1),
    sizeBytes: Number(row.size_bytes ?? 0),
    magnet: String(row.magnet),
  };
}

const COLUMNS = 'infohash, name, kind, artist, album, year, genre, songs, albums, size_bytes, magnet';

/** Every torrent we give away, by artist. A few hundred rows, so it is read whole. */
export async function listMusic(): Promise<MusicTorrent[]> {
  const { data, error } = await db().from('own_music_torrents').select(COLUMNS).order('artist').order('name').limit(1000);
  if (error) throw new Error(error.message);
  return ((data ?? []) as Record<string, unknown>[]).map(toTorrent);
}

/** The .torrent file itself, or null when the infohash is not one of ours. */
export async function musicTorrentFile(infohash: string): Promise<{ name: string; bytes: Buffer } | null> {
  const { data, error } = await db().from('own_music_torrents').select('name, torrent_b64').eq('infohash', infohash).maybeSingle();
  if (error) throw new Error(error.message);
  const row = data as { name: string; torrent_b64: string } | null;
  return row ? { name: row.name, bytes: Buffer.from(row.torrent_b64, 'base64') } : null;
}

/** One entry per band, its albums and its discography together. */
export function byArtist(torrents: MusicTorrent[]): MusicArtist[] {
  const artists = new Map<string, MusicArtist>();
  for (const torrent of torrents) {
    let entry = artists.get(torrent.artist);
    if (!entry) {
      entry = {
        artist: torrent.artist,
        genre: null,
        songs: 0,
        albums: [],
        discography: null,
      };
      artists.set(torrent.artist, entry);
    }
    entry.genre ??= torrent.genre;
    if (torrent.kind === 'discography') entry.discography = torrent;
    else {
      entry.albums.push(torrent);
      entry.songs += torrent.songs;
    }
  }
  return [...artists.values()].sort((a, b) => a.artist.localeCompare(b.artist));
}

const fold = (value: string): string => value.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();

/** Bands whose name, genre or an album matches every word of the search. */
export function searchArtists(artists: MusicArtist[], query: string): MusicArtist[] {
  const words = fold(query).split(/\s+/).filter(Boolean);
  if (!words.length) return artists;
  return artists.filter((entry) => {
    const text = fold([entry.artist, entry.genre ?? '', ...entry.albums.map((album) => album.album ?? '')].join(' '));
    return words.every((word) => text.includes(word));
  });
}

export interface MusicTotals {
  artists: number;
  albums: number;
  songs: number;
  /** Bytes of the albums alone: a discography holds the same songs again. */
  bytes: number;
}

export function musicTotals(torrents: MusicTorrent[]): MusicTotals {
  const albums = torrents.filter((torrent) => torrent.kind === 'album');
  return {
    artists: new Set(torrents.map((torrent) => torrent.artist)).size,
    albums: albums.length,
    songs: albums.reduce((sum, album) => sum + album.songs, 0),
    bytes: albums.reduce((sum, album) => sum + album.sizeBytes, 0),
  };
}
