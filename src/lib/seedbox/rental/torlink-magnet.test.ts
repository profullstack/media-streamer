import { describe, expect, it } from 'vitest';
import type { HostConnection } from './hosts';
import { TorlinkClient, torlinkMagnet } from './torlink';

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

/*
 * The daemons stop seeding two hours after a torrent finishes unless the
 * torrent carries its own limit, so anything that must keep seeding (a lease on
 * the swarm market) has to say so, and has to say it in the shape torlink reads.
 */
describe('seed time on the wire', () => {
  const conn: HostConnection = {
    http: { baseUrl: 'http://host.test:9161', token: 'add-token', addPath: '/add', auth: { kind: 'bearer' }, magnetField: 'magnet' },
    files: { baseUrl: 'http://host.test:9160', auth: { kind: 'bearer', token: 'files-token' } },
  };

  function client(answer: unknown = { ok: true, outcome: 'added' }) {
    const sent: { path: string; body: Record<string, unknown> }[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
      sent.push({ path: new URL(String(input)).pathname, body: init.body ? JSON.parse(String(init.body)) : {} });
      return Response.json(answer);
    }) as typeof fetch;
    return { torlink: new TorlinkClient(conn, fetchImpl), sent };
  }

  it('sends an add with no seedTime unless one is asked for, as it always did', async () => {
    const { torlink, sent } = client();
    await torlink.add(`magnet:?xt=urn:btih:${HASH}`);
    expect(sent).toEqual([{ path: '/add', body: { magnet: `magnet:?xt=urn:btih:${HASH}` } }]);
  });

  it('sends a seed time as whole seconds, and never the 0 that means "seed for ever"', async () => {
    const { torlink, sent } = client();
    await torlink.add(`magnet:?xt=urn:btih:${HASH}`, { seedTimeSeconds: 2_674_800 });
    await torlink.add(`magnet:?xt=urn:btih:${HASH}`, { seedTimeSeconds: 0.2 });
    expect(sent.map((s) => s.body.seedTime)).toEqual([2_674_800, 1]);
  });

  it('says when the host already had the torrent, because then the seed time was not applied', async () => {
    expect((await client({ ok: true, outcome: 'duplicate' }).torlink.add('magnet:?xt=urn:btih:' + HASH, { seedTimeSeconds: 60 })).duplicate).toBe(true);
    expect((await client().torlink.add('magnet:?xt=urn:btih:' + HASH)).duplicate).toBe(false);
  });

  it('sets, and clears, a torrent\'s own limit through /control', async () => {
    const { torlink, sent } = client();
    await torlink.control(HASH, 'seed-time', { seedTimeSeconds: 3600 });
    await torlink.control(HASH, 'seed-time');
    await torlink.control(HASH, 'start-seed');
    await torlink.control(HASH, 'delete');
    expect(sent.map((s) => s.body)).toEqual([
      { id: HASH, action: 'seed-time', seedTime: 3600 },
      { id: HASH, action: 'seed-time', seedTime: '' },
      { id: HASH, action: 'start-seed' },
      { id: HASH, action: 'delete' },
    ]);
  });

  it('reads a finished torrent\'s own limit from /downloads', async () => {
    const { torlink } = client({
      downloads: [],
      seeds: [
        { id: HASH, name: 'a', status: 'seeding', peers: 1, seedTimeMs: 7_200_000, seedUntil: 1_800_000_000_000 },
        { id: 'b'.repeat(40), name: 'b', status: 'paused', peers: 0 },
        { id: 'c'.repeat(40), name: 'c', status: 'seeding', peers: 0, seedTimeMs: 0, seedUntil: null },
      ],
    });
    const status = await torlink.status();
    expect(status?.get(HASH)).toMatchObject({ complete: true, seedTimeMs: 7_200_000, seedUntil: 1_800_000_000_000 });
    // No limit of its own: the daemon default applies, which torlink does not report.
    expect(status?.get('b'.repeat(40))).toMatchObject({ status: 'paused', complete: true });
    expect(status?.get('b'.repeat(40))?.seedTimeMs).toBeUndefined();
    expect(status?.get('c'.repeat(40))).toMatchObject({ seedTimeMs: 0, seedUntil: null });
  });
});
