/**
 * What we already know about a torrent, from its infohash alone.
 *
 * A magnet or a bare hash names a torrent without saying how big it is, and
 * the forms used to make the member type the size in. We usually know it:
 *
 *   1. our own index (bt_torrents), which has the name, size and file count;
 *   2. the DHT crawl (torrents, some 19 million rows keyed by infohash);
 *   3. one of our seedboxes that already holds the torrent, which can be asked
 *      what it has on disk.
 *
 * The first that answers wins, cheapest first: two primary-key reads, then at
 * most one status call per live host. Nothing here joins a swarm or fetches
 * metadata from peers. When none of the three knows the torrent the answer is
 * null and the caller asks the member, as before.
 *
 * (Anthony, 2026-12-29: "you should be able to fetch all size et al from
 * torrent/hash".)
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import { createServerClient } from '@/lib/supabase';
import { connectHost, processEnv, type EnvReader, type RentalHost } from './rental/hosts';
import { createHealthProbe, type HealthProbe } from './rental/health';
import { supabaseRentalRepo } from './rental/repository';
import { TorlinkClient } from './rental/torlink';

export interface TorrentFacts {
  infohash: string;
  name: string | null;
  sizeBytes: number;
  fileCount: number | null;
  /** Where it came from: our index, the DHT crawl, or a seedbox that holds it. */
  source: 'index' | 'crawl' | 'seedbox';
}

type Found = Omit<TorrentFacts, 'infohash' | 'source'>;

export interface LookupDeps {
  index: (infohash: string) => Promise<Found | null>;
  crawl: (infohash: string) => Promise<Found | null>;
  seedboxes: (infohash: string) => Promise<Found | null>;
}

function db(): SupabaseClient {
  return createServerClient() as unknown as SupabaseClient;
}

/** A positive whole number of bytes, or null. Postgres bigints arrive as numbers or strings. */
function bytes(value: unknown): number | null {
  const n = typeof value === 'string' ? Number(value) : value;
  return typeof n === 'number' && Number.isSafeInteger(n) && n > 0 ? n : null;
}

function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

async function fromIndex(infohash: string): Promise<Found | null> {
  const { data } = await db()
    .from('bt_torrents')
    .select('name, clean_title, total_size, file_count')
    .eq('infohash', infohash)
    .maybeSingle();
  const row = data as Record<string, unknown> | null;
  const sizeBytes = bytes(row?.total_size);
  if (!row || sizeBytes === null) return null;
  return { name: text(row.name) ?? text(row.clean_title), sizeBytes, fileCount: count(row.file_count) };
}

async function fromCrawl(infohash: string): Promise<Found | null> {
  // info_hash is bytea and the table's primary key: `\x<hex>` is how PostgREST
  // takes a bytea literal (src/lib/dht/queries.ts does the same). One index read.
  const { data } = await db()
    .from('torrents')
    .select('name, size, files_count')
    .eq('info_hash', `\\x${infohash}`)
    .maybeSingle();
  const row = data as Record<string, unknown> | null;
  const sizeBytes = bytes(row?.size);
  if (!row || sizeBytes === null) return null;
  return { name: text(row.name), sizeBytes, fileCount: count(row.files_count) };
}

/**
 * Ask the live hosts of our pool. Only a finished copy counts: a download in
 * progress has a name but not yet its full size on disk.
 */
export async function fromSeedboxes(
  infohash: string,
  deps: {
    listHosts: () => Promise<RentalHost[]>;
    env: EnvReader;
    fetchImpl: typeof fetch;
    isUp: HealthProbe;
  }
): Promise<Found | null> {
  const hosts = await deps.listHosts();
  const answers = await Promise.all(
    hosts.map(async (host): Promise<Found | null> => {
      const conn = connectHost(host, deps.env);
      if (!conn || !(await deps.isUp(conn.http.baseUrl))) return null;
      const client = new TorlinkClient(conn, deps.fetchImpl);
      const entry = (await client.status())?.get(infohash);
      if (!entry || !entry.complete || !entry.name) return null;
      const tree = await client.tree(entry.name);
      const sizeBytes = bytes(tree?.totalBytes);
      if (sizeBytes === null) return null;
      return { name: entry.name, sizeBytes, fileCount: count(tree?.files.length) };
    })
  );
  return answers.find((answer) => answer !== null) ?? null;
}

let probe: HealthProbe | null = null;

const defaults: LookupDeps = {
  index: fromIndex,
  crawl: fromCrawl,
  seedboxes: (infohash) =>
    fromSeedboxes(infohash, {
      listHosts: () => supabaseRentalRepo.listHosts(),
      env: processEnv,
      fetchImpl: (...args) => fetch(...args),
      isUp: (probe ??= createHealthProbe((...args) => fetch(...args))),
    }),
};

/** What we know about this infohash, or null. Never throws: a source that fails is skipped. */
export async function lookupTorrent(infohash: string, deps: LookupDeps = defaults): Promise<TorrentFacts | null> {
  const hash = infohash.toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(hash)) return null;
  const sources: [TorrentFacts['source'], (h: string) => Promise<Found | null>][] = [
    ['index', deps.index],
    ['crawl', deps.crawl],
    ['seedbox', deps.seedboxes],
  ];
  for (const [source, ask] of sources) {
    const found = await ask(hash).catch(() => null);
    if (found) return { infohash: hash, ...found, source };
  }
  return null;
}
