import { describe, expect, it } from 'vitest';

import type { LoadedSeedbox } from './account-config';
import type { SeedboxConfig, SeedboxHttpConfig } from './config';
import type { LocationRepo, TorrentLocation } from './locations';
import { askBox, findTorrentProgress, type BoxAnswer } from './progress';

const HASH = 'a'.repeat(40);

function box(id: string, http = true): LoadedSeedbox {
  const config = {
    http: http ? { baseUrl: `http://${id}.test:9161`, token: 't', addPath: '/add', auth: { kind: 'bearer' }, magnetField: 'magnet' } : null,
    ssh: null,
    files: null,
  } as unknown as SeedboxConfig;
  return { id, name: id.toUpperCase(), isDefault: id === 'box-1', config };
}

function memory(initial?: TorrentLocation): LocationRepo & { rows: Map<string, TorrentLocation> } {
  const rows = new Map<string, TorrentLocation>();
  if (initial) rows.set(`${initial.accountId}:${initial.infohash}`, initial);
  return {
    rows,
    get: async (a, h) => rows.get(`${a}:${h}`) ?? null,
    put: async (l) => void rows.set(`${l.accountId}:${l.infohash}`, l),
    remove: async (a, h) => void rows.delete(`${a}:${h}`),
  };
}

const found = (progress = 0.4): BoxAnswer => ({
  kind: 'found',
  progress: { found: true, done: false, status: 'downloading', progress, speed: 10, peers: 2, name: 'Thing' },
});

/** Which boxes hold the torrent, and a record of who was asked. */
function asker(holders: string[], failing: string[] = []) {
  const asked: string[] = [];
  const ask = async (http: SeedboxHttpConfig): Promise<BoxAnswer> => {
    const id = /\/\/(box-\d)/.exec(http.baseUrl)?.[1] ?? '';
    asked.push(id);
    if (failing.includes(id)) return { kind: 'error', message: 'ECONNREFUSED' };
    return holders.includes(id) ? found() : { kind: 'absent' };
  };
  return { ask, asked };
}

describe('findTorrentProgress', () => {
  it('asks only the box the list names', async () => {
    const { ask, asked } = asker(['box-2']);
    const out = await findTorrentProgress({
      accountId: 'acct',
      infohash: HASH,
      boxes: [box('box-1'), box('box-2'), box('box-3')],
      locations: memory({ accountId: 'acct', infohash: HASH, seedboxId: 'box-2', name: null }),
      ask,
    });
    expect(out).toMatchObject({ found: true, progress: 0.4, seedbox: { id: 'box-2', name: 'BOX-2' } });
    expect(asked).toEqual(['box-2']);
  });

  it('finds a torrent sent before the list existed, on a box that is not the default, and records it', async () => {
    const { ask, asked } = asker(['box-3']);
    const locations = memory();
    const out = await findTorrentProgress({
      accountId: 'acct',
      infohash: HASH,
      boxes: [box('box-1'), box('box-2'), box('box-3')],
      locations,
      ask,
    });
    expect(out).toMatchObject({ found: true, seedbox: { id: 'box-3' } });
    expect(asked.sort()).toEqual(['box-1', 'box-2', 'box-3']);
    expect(locations.rows.get(`acct:${HASH}`)?.seedboxId).toBe('box-3');
  });

  it('starts with the box the send answered with', async () => {
    const { ask, asked } = asker(['box-2']);
    await findTorrentProgress({
      accountId: 'acct',
      infohash: HASH,
      boxes: [box('box-1'), box('box-2')],
      locations: memory(),
      requestedId: 'box-2',
      ask,
    });
    expect(asked).toEqual(['box-2']);
  });

  it('is not found when no box knows it', async () => {
    const { ask } = asker([]);
    const out = await findTorrentProgress({ accountId: 'acct', infohash: HASH, boxes: [box('box-1'), box('box-2')], locations: memory(), ask });
    expect(out).toEqual({ found: false });
  });

  it('reports the error only when every box failed to answer', async () => {
    const one = asker([], ['box-1']);
    expect(
      await findTorrentProgress({ accountId: 'acct', infohash: HASH, boxes: [box('box-1'), box('box-2')], locations: memory(), ask: one.ask })
    ).toEqual({ found: false });
    const all = asker([], ['box-1', 'box-2']);
    expect(
      await findTorrentProgress({ accountId: 'acct', infohash: HASH, boxes: [box('box-1'), box('box-2')], locations: memory(), ask: all.ask })
    ).toEqual({ found: false, error: 'ECONNREFUSED' });
  });

  it('says nothing is configured when no box has an add-API', async () => {
    const { ask } = asker([]);
    expect(
      await findTorrentProgress({ accountId: 'acct', infohash: HASH, boxes: [box('box-1', false)], locations: memory(), ask })
    ).toEqual({ configured: false });
  });

  it('still answers when the list cannot be read', async () => {
    const { ask } = asker(['box-1']);
    const broken: LocationRepo = {
      get: async () => {
        throw new Error('no such table');
      },
      put: async () => {
        throw new Error('no such table');
      },
      remove: async () => undefined,
    };
    const out = await findTorrentProgress({ accountId: 'acct', infohash: HASH, boxes: [box('box-1')], locations: broken, ask });
    expect(out).toMatchObject({ found: true, seedbox: { id: 'box-1' } });
  });
});

describe('askBox', () => {
  const http = { baseUrl: 'http://box.test:9161/', token: 'tok', addPath: '/add', auth: { kind: 'bearer' }, magnetField: 'magnet' } as unknown as SeedboxHttpConfig;
  const respond = (body: unknown, status = 200): typeof fetch =>
    (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

  it('turns torlink percent into a 0-1 fraction and reads seeding as done', async () => {
    const dl = await askBox(http, HASH, respond({ downloads: [{ id: HASH.toUpperCase(), name: 'T', status: 'downloading', progress: 37, peers: 4, speed: 9 }] }));
    expect(dl).toMatchObject({ kind: 'found', progress: { progress: 0.37, done: false, peers: 4, speed: 9 } });
    const seed = await askBox(http, HASH, respond({ downloads: [], seeds: [{ id: HASH, name: 'T' }] }));
    expect(seed).toMatchObject({ kind: 'found', progress: { progress: 1, done: true, status: 'seeding' } });
  });

  it('is absent for an unknown infohash and an error for a refusal or a failure', async () => {
    expect(await askBox(http, HASH, respond({ downloads: [], seeds: [] }))).toEqual({ kind: 'absent' });
    expect(await askBox(http, HASH, respond({ error: 'unauthorized' }, 401))).toEqual({ kind: 'error', message: 'torlink /status returned 401' });
    const boom = (async () => {
      throw new Error('fetch failed');
    }) as unknown as typeof fetch;
    expect(await askBox(http, HASH, boom)).toEqual({ kind: 'error', message: 'fetch failed' });
  });
});
