/** The peer list wired to the real pool, trackers and swarm. Server only. */
import { reverse } from 'node:dns/promises';
import type { SupabaseClient } from '@supabase/supabase-js';
import { isPublicAddress } from '@/lib/own-music/publish/fetch-file';
import { connectHost, processEnv } from '@/lib/seedbox/rental/hosts';
import { supabaseRentalRepo } from '@/lib/seedbox/rental/repository';
import { TorlinkClient } from '@/lib/seedbox/rental/torlink';
import { createServerClient } from '@/lib/supabase';
import { announce } from './announce';
import { probePeer } from './probe';
import { findPeers, type PeerDeps, type PeerTarget } from './service';
import type { PeerReport } from './types';

/** Our own music, a free upload to our pool, or something the house is paid to seed. */
async function ourTorrent(infohash: string): Promise<boolean> {
  const db = createServerClient() as unknown as SupabaseClient;
  const found = await Promise.all([
    db.from('own_music_torrents').select('infohash').eq('infohash', infohash).limit(1),
    db.from('seedbox_pool_keeps').select('infohash').eq('infohash', infohash).limit(1),
    db.from('openswarm_house_leases').select('infohash').eq('infohash', infohash).eq('status', 'held').limit(1),
  ]);
  return found.some((result) => {
    if (result.error) throw new Error(result.error.message);
    return (result.data ?? []).length > 0;
  });
}

const deps: PeerDeps = {
  hosts: () => supabaseRentalRepo.listHosts(),
  // `active` says whether a box is rented out. One that is not may still be seeding.
  box: (host) => {
    const conn = connectHost({ ...host, active: true }, processEnv);
    return conn ? new TorlinkClient(conn, (...args) => fetch(...args)) : null;
  },
  ourTorrent,
  announce,
  probe: probePeer,
  hostname: (ip) =>
    Promise.race([
      reverse(ip).then((names) => names[0] ?? null, () => null),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 2000).unref()),
    ]),
  isPublic: isPublicAddress,
  now: () => new Date(),
};

/** Long enough that a refresh button cannot hammer trackers, short enough to watch a copy move. */
const KEEP_MS = 20_000;
const recent = new Map<string, { until: number; report: Promise<PeerReport> }>();

export function peersOf(target: PeerTarget): Promise<PeerReport> {
  const now = Date.now();
  for (const [key, entry] of recent) if (entry.until <= now) recent.delete(key);
  const hit = recent.get(target.infohash);
  if (hit) return hit.report;
  const report = findPeers(target, deps);
  const entry = { until: Number.POSITIVE_INFINITY, report };
  recent.set(target.infohash, entry);
  report.then(
    () => {
      entry.until = Date.now() + KEEP_MS;
    },
    () => recent.delete(target.infohash)
  );
  return report;
}

export { withoutAddresses } from './service';
