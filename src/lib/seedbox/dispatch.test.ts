import { describe, expect, it } from 'vitest';

import type { LoadedSeedbox } from './account-config';
import type { SeedboxConfig } from './config';
import { sendToAccountSeedbox, type DispatchDeps } from './dispatch';
import type { LocationRepo, TorrentLocation } from './locations';

const HASH = 'a'.repeat(40);
const MAGNET = `magnet:?xt=urn:btih:${HASH}&dn=Thing`;

function box(id: string, kind: 'http' | 'files-only' = 'http'): LoadedSeedbox {
  const http = { baseUrl: `http://${id}.test:9161`, token: 't', addPath: '/add', auth: { kind: 'bearer' }, magnetField: 'magnet' };
  const config = {
    http: kind === 'http' ? http : null,
    ssh: null,
    files: { baseUrl: `http://${id}.test:9160`, auth: { kind: 'bearer', token: 't' } },
  } as unknown as SeedboxConfig;
  return { id, name: id.toUpperCase(), isDefault: id === 'box-1', config };
}

function memoryLocations(): LocationRepo & { rows: Map<string, TorrentLocation> } {
  const rows = new Map<string, TorrentLocation>();
  return {
    rows,
    get: async (accountId, infohash) => rows.get(`${accountId}:${infohash}`) ?? null,
    put: async (loc) => void rows.set(`${loc.accountId}:${loc.infohash}`, loc),
    remove: async (accountId, infohash) => void rows.delete(`${accountId}:${infohash}`),
  };
}

function setup(boxes: LoadedSeedbox[], roll = 0) {
  const sent: string[] = [];
  const locations = memoryLocations();
  const state = { roll, fail: false };
  const deps: DispatchDeps = {
    loadAll: async () => boxes,
    locations,
    send: async (_magnet, _name, _transport, config) => {
      sent.push(config.http?.baseUrl ?? 'none');
      return state.fail
        ? { ok: false, transport: 'http', message: 'daemon said no' }
        : { ok: true, transport: 'http', message: 'Sent' };
    },
    random: () => state.roll,
  };
  return { deps, sent, locations, state };
}

describe('sendToAccountSeedbox', () => {
  it('sends to one box picked at random and records where it went', async () => {
    const { deps, sent, locations, state } = setup([box('box-1'), box('box-2')]);
    state.roll = 0.99;
    const out = await sendToAccountSeedbox({ accountId: 'acct', magnet: MAGNET, name: 'Thing' }, deps);
    expect(out.status).toBe(200);
    expect(out.body).toMatchObject({ success: true, already: false, seedbox: { id: 'box-2', name: 'BOX-2' } });
    // One box got it, not both.
    expect(sent).toEqual(['http://box-2.test:9161']);
    expect(locations.rows.get(`acct:${HASH}`)?.seedboxId).toBe('box-2');
  });

  it('never puts the same torrent on a second box', async () => {
    const { deps, sent, state } = setup([box('box-1'), box('box-2')]);
    state.roll = 0.99;
    await sendToAccountSeedbox({ accountId: 'acct', magnet: MAGNET, name: 'Thing' }, deps);
    // The dice now say box-1, and the owner even asks for it: it stays on box-2.
    state.roll = 0;
    const again = await sendToAccountSeedbox({ accountId: 'acct', magnet: MAGNET, name: 'Thing', seedboxId: 'box-1' }, deps);
    expect(again.body).toMatchObject({ already: true, seedbox: { id: 'box-2' } });
    expect(sent).toEqual(['http://box-2.test:9161', 'http://box-2.test:9161']);
  });

  it('honours the box the owner named for a torrent they do not have yet', async () => {
    const { deps, sent } = setup([box('box-1'), box('box-2')], 0);
    const out = await sendToAccountSeedbox({ accountId: 'acct', magnet: MAGNET, name: 'Thing', seedboxId: 'box-2' }, deps);
    expect(out.body).toMatchObject({ seedbox: { id: 'box-2' }, already: false });
    expect(sent).toEqual(['http://box-2.test:9161']);
  });

  it('answers 404 for a box that is not on the account rather than using another', async () => {
    const { deps, sent } = setup([box('box-1')]);
    const out = await sendToAccountSeedbox({ accountId: 'acct', magnet: MAGNET, name: 'Thing', seedboxId: 'nope' }, deps);
    expect(out.status).toBe(404);
    expect(sent).toEqual([]);
  });

  it('skips a box that can only play files', async () => {
    const { deps, sent, state } = setup([box('box-1', 'files-only'), box('box-2')]);
    state.roll = 0; // would be box-1 if it counted
    await sendToAccountSeedbox({ accountId: 'acct', magnet: MAGNET, name: 'Thing' }, deps);
    expect(sent).toEqual(['http://box-2.test:9161']);
  });

  it('answers 403 with no box that can take a send', async () => {
    const { deps } = setup([box('box-1', 'files-only')]);
    expect((await sendToAccountSeedbox({ accountId: 'acct', magnet: MAGNET, name: 'Thing' }, deps)).status).toBe(403);
    expect((await sendToAccountSeedbox({ accountId: 'acct', magnet: MAGNET, name: 'Thing' }, setup([]).deps)).status).toBe(403);
  });

  it('records nothing when the seedbox refused the torrent', async () => {
    const { deps, locations, state } = setup([box('box-1')]);
    state.fail = true;
    const out = await sendToAccountSeedbox({ accountId: 'acct', magnet: MAGNET, name: 'Thing' }, deps);
    expect(out.status).toBe(502);
    expect(out.body).toMatchObject({ error: 'daemon said no', seedbox: { id: 'box-1' } });
    expect(locations.rows.size).toBe(0);
  });

  it('still sends when the list cannot be read or written', async () => {
    const { deps, sent } = setup([box('box-1')]);
    deps.locations = {
      get: async () => {
        throw new Error('relation "account_seedbox_torrents" does not exist');
      },
      put: async () => {
        throw new Error('relation "account_seedbox_torrents" does not exist');
      },
      remove: async () => undefined,
    };
    const out = await sendToAccountSeedbox({ accountId: 'acct', magnet: MAGNET, name: 'Thing' }, deps);
    expect(out.status).toBe(200);
    expect(sent).toHaveLength(1);
  });
});
