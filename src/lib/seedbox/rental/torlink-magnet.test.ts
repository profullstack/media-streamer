import { describe, expect, it } from 'vitest';
import { torlinkMagnet } from './torlink';

const HASH = '08ada5a7a6183aae1e09d831df6748d566095a10';

describe('torlinkMagnet', () => {
  it('drops xs (torlink 1.11 answers 400 to it) and keeps dn, tr and ws', () => {
    const raw =
      `magnet:?xt=urn:btih:${HASH}&dn=Sintel&tr=udp%3A%2F%2Ftracker.opentrackr.org%3A1337` +
      '&ws=https%3A%2F%2Fwebtorrent.io%2Ftorrents%2F&xs=https%3A%2F%2Fwebtorrent.io%2Ftorrents%2Fsintel.torrent';
    const out = torlinkMagnet(raw, HASH);
    expect(out.startsWith(`magnet:?xt=urn:btih:${HASH}&`)).toBe(true);
    expect(out).not.toContain('xs=');
    const q = new URLSearchParams(out.slice('magnet:?'.length));
    expect(q.get('dn')).toBe('Sintel');
    expect(q.get('tr')).toBe('udp://tracker.opentrackr.org:1337');
    expect(q.get('ws')).toBe('https://webtorrent.io/torrents/');
  });

  it('uses the parsed hex infohash even for a base32 or upper-case xt', () => {
    const out = torlinkMagnet('magnet:?xt=urn:btih:BCW2LJ5GDA5K4HQJ3AY56R2IVVTAJ2QQ&dn=a', HASH.toUpperCase());
    expect(out).toBe(`magnet:?xt=urn:btih:${HASH}&dn=a`);
  });

  it('folds indexed keys and drops unknown ones', () => {
    const out = torlinkMagnet(`magnet:?xt=urn:btih:${HASH}&tr.1=udp%3A%2F%2Fa%3A1&tr.2=udp%3A%2F%2Fb%3A2&xl=123&as=x&kt=y`, HASH);
    const q = new URLSearchParams(out.slice('magnet:?'.length));
    expect(q.getAll('tr')).toEqual(['udp://a:1', 'udp://b:2']);
    expect(out).not.toMatch(/xl=|as=|kt=/);
  });
});
