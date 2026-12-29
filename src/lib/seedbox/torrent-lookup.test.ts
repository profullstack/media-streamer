import { describe, expect, it } from 'vitest';

import type { RentalHost } from './rental/hosts';
import { fromSeedboxes, lookupTorrent, type LookupDeps } from './torrent-lookup';

const HASH = '7abd242bcc039e5fdb4d042d664bd35acf980820';

function deps(over: Partial<LookupDeps> = {}): LookupDeps & { asked: string[] } {
  const asked: string[] = [];
  const none = (name: string) => async () => {
    asked.push(name);
    return null;
  };
  const base: LookupDeps = { index: none('index'), crawl: none('crawl'), seedboxes: none('seedboxes') };
  const merged = { ...base, ...over };
  return {
    asked,
    index: async (h) => (over.index ? (asked.push('index'), over.index(h)) : merged.index(h)),
    crawl: async (h) => (over.crawl ? (asked.push('crawl'), over.crawl(h)) : merged.crawl(h)),
    seedboxes: async (h) => (over.seedboxes ? (asked.push('seedboxes'), over.seedboxes(h)) : merged.seedboxes(h)),
  };
}

describe('lookupTorrent', () => {
  it('answers from our index first and asks nobody else', async () => {
    const d = deps({ index: async () => ({ name: 'Some Album (2025)', sizeBytes: 122_517_889, fileCount: 11 }) });
    expect(await lookupTorrent(HASH.toUpperCase(), d)).toEqual({
      infohash: HASH,
      name: 'Some Album (2025)',
      sizeBytes: 122_517_889,
      fileCount: 11,
      source: 'index',
    });
    expect(d.asked).toEqual(['index']);
  });

  it('falls through to the crawl, then to a seedbox that holds it', async () => {
    const crawl = deps({ crawl: async () => ({ name: 'From the crawl', sizeBytes: 5, fileCount: null }) });
    expect((await lookupTorrent(HASH, crawl))?.source).toBe('crawl');
    expect(crawl.asked).toEqual(['index', 'crawl']);

    const box = deps({ seedboxes: async () => ({ name: 'On a box', sizeBytes: 7, fileCount: 2 }) });
    expect(await lookupTorrent(HASH, box)).toMatchObject({ source: 'seedbox', sizeBytes: 7 });
    expect(box.asked).toEqual(['index', 'crawl', 'seedboxes']);
  });

  it('skips a source that fails instead of failing the lookup', async () => {
    const d = deps({
      index: async () => {
        throw new Error('relation does not exist');
      },
      crawl: async () => ({ name: null, sizeBytes: 9, fileCount: null }),
    });
    expect(await lookupTorrent(HASH, d)).toMatchObject({ source: 'crawl', sizeBytes: 9 });
  });

  it('is null when nobody knows the torrent, and for something that is not a hash', async () => {
    expect(await lookupTorrent(HASH, deps())).toBeNull();
    const d = deps();
    expect(await lookupTorrent('not-a-hash', d)).toBeNull();
    expect(d.asked).toEqual([]);
  });
});

describe('fromSeedboxes', () => {
  const ENV: Record<string, string> = {
    SEEDBOX_RENTAL_ADD_API_URL: 'http://a.test:9161',
    SEEDBOX_RENTAL_FILES_URL: 'http://a.test:9160',
    SEEDBOX_RENTAL_API_TOKEN: 'add-token',
    SEEDBOX_RENTAL_FILES_TOKEN: 'files-token',
  };
  const host: RentalHost = {
    id: 'host-1',
    slug: 'vienna-1',
    label: 'BitTorrented seedbox',
    region: 'Vienna, AT',
    priceUsdPerGb: 0.008,
    capacityGb: 100,
    freeGb: 100,
    addApiUrlEnv: 'SEEDBOX_RENTAL_ADD_API_URL',
    filesUrlEnv: 'SEEDBOX_RENTAL_FILES_URL',
    addTokenEnv: 'SEEDBOX_RENTAL_API_TOKEN',
    filesTokenEnv: 'SEEDBOX_RENTAL_FILES_TOKEN',
    active: true,
  };

  /** A torlink that seeds one torrent: a folder of two files. */
  function torlink(state: { seeding: boolean }): typeof fetch {
    return (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.port === '9161') {
        return Response.json({
          downloads: state.seeding ? [] : [{ id: HASH, name: 'Album', status: 'downloading', progress: 40, peers: 1, speed: 1 }],
          seeds: state.seeding ? [{ id: HASH, name: 'Album', status: 'seeding', peers: 0, uploaded: 0 }] : [],
        });
      }
      const path = decodeURIComponent(url.pathname);
      if (path === '/Album' || path === '/Album/') {
        return Response.json({
          entries: [
            { name: 'a.flac', type: 'file', size: 1000 },
            { name: 'b.flac', type: 'file', size: 2500 },
          ],
        });
      }
      return Response.json({ error: 'not found' }, { status: 404 });
    }) as unknown as typeof fetch;
  }

  const base = { listHosts: async () => [host], env: (n: string) => ENV[n], isUp: async () => true };

  it('reads the name and the size on disk from a host that has finished it', async () => {
    const found = await fromSeedboxes(HASH, { ...base, fetchImpl: torlink({ seeding: true }) });
    expect(found).toEqual({ name: 'Album', sizeBytes: 3500, fileCount: 2 });
  });

  it('does not answer from a download still in progress', async () => {
    expect(await fromSeedboxes(HASH, { ...base, fetchImpl: torlink({ seeding: false }) })).toBeNull();
  });

  it('never asks a host that is down', async () => {
    let called = 0;
    const fetchImpl = (async () => {
      called += 1;
      return Response.json({});
    }) as unknown as typeof fetch;
    expect(await fromSeedboxes(HASH, { ...base, isUp: async () => false, fetchImpl })).toBeNull();
    expect(called).toBe(0);
  });
});
