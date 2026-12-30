import { describe, expect, it } from 'vitest';
import { byArtist, musicTotals, searchArtists, type MusicTorrent } from './index';

const torrent = (change: Partial<MusicTorrent>): MusicTorrent => ({
  infohash: 'a'.repeat(40),
  name: 'x',
  kind: 'album',
  artist: 'Þrøngva',
  album: 'After the Winter of Want',
  year: '2026',
  genre: 'Folk Metal',
  songs: 6,
  albums: 1,
  sizeBytes: 100,
  magnet: 'magnet:?xt=urn:btih:x',
  ...change,
});

const list = [
  torrent({}),
  torrent({ album: 'When the Ravens Lied', songs: 5 }),
  torrent({
    kind: 'discography',
    album: null,
    songs: 11,
    albums: 2,
    sizeBytes: 200,
  }),
  torrent({
    artist: 'Bus Fare Riot',
    album: 'Late Night Ticket Fights',
    genre: 'Punk',
  }),
];

describe('own music', () => {
  it('puts a band, its albums and its discography together', () => {
    const artists = byArtist(list);
    expect(artists.map((entry) => entry.artist)).toEqual(['Bus Fare Riot', 'Þrøngva']);
    expect(artists[1]?.albums).toHaveLength(2);
    expect(artists[1]?.discography?.songs).toBe(11);
    expect(artists[1]?.songs).toBe(11);
  });

  it('finds a band by genre, album or part of its name', () => {
    const artists = byArtist(list);
    expect(searchArtists(artists, 'punk').map((entry) => entry.artist)).toEqual(['Bus Fare Riot']);
    expect(searchArtists(artists, 'ravens metal').map((entry) => entry.artist)).toEqual(['Þrøngva']);
    expect(searchArtists(artists, 'nothing')).toEqual([]);
    expect(searchArtists(artists, '  ')).toHaveLength(2);
  });

  it('counts a song once, though a discography holds it again', () => {
    expect(musicTotals(list)).toEqual({
      artists: 2,
      albums: 3,
      songs: 17,
      bytes: 300,
    });
  });
});
