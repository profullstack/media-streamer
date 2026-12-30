/**
 * Who is in a torrent's swarm, one row per peer.
 *
 * Anthony, 2026-12-30: "we should be able to see individual peers (ie: our seedboxes
 * seeding this)". Two sources:
 *
 *   1. Our own boxes, asked directly. They know what they hold, so this is exact, and it
 *      works when no tracker does.
 *   2. Everybody else, from the trackers, then asked over the wire what they have.
 *
 * The second means appearing in the swarm for a moment, so it is done only for a torrent
 * we seed ourselves (`ourTorrent`): never for something that merely is in the index.
 */
import type { RentalHost } from '@/lib/seedbox/rental/hosts';
import type { TorlinkTorrent } from '@/lib/seedbox/rental/torlink';
import { ASKING_PORT, type Endpoint } from './announce';
import type { Probe } from './probe';
import type { Peer, PeerReport } from './types';

/** The most strangers one look contacts. */
export const MAX_PROBES = 60;
const PROBES_AT_ONCE = 20;

export interface BoxClient {
  status(): Promise<Map<string, TorlinkTorrent> | null>;
  network(): Promise<{ peerPort: number | null } | null>;
}

export interface PeerDeps {
  hosts(): Promise<RentalHost[]>;
  /** Null when the box has no address or key configured. */
  box(host: RentalHost): BoxClient | null;
  ourTorrent(infohash: string): Promise<boolean>;
  announce(tracker: string, infohash: string): Promise<Endpoint[] | null>;
  probe(peer: Endpoint, infohash: string, pieces: number): Promise<Probe | null>;
  hostname(ip: string): Promise<string | null>;
  isPublic(ip: string): boolean;
  now(): Date;
}

export interface PeerTarget {
  infohash: string;
  pieces: number;
  trackers: string[];
}

const at = (peer: Endpoint): string => (peer.ip.includes(':') ? `[${peer.ip}]:${peer.port}` : `${peer.ip}:${peer.port}`);

async function pooled<T, R>(items: T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        out[index] = await work(items[index] as T);
      }
    })
  );
  return out;
}

const nobody = { connections: null, downloadSpeed: null, uploaded: null, seedUntil: null };

function boxPeer(host: RentalHost, port: number | null, torrent: TorlinkTorrent): Peer {
  const seeding = torrent.complete && torrent.status === 'seeding';
  const until = torrent.seedTimeMs === 0 ? 'never' : torrent.seedUntil ? new Date(torrent.seedUntil).toISOString() : null;
  return {
    key: `box:${host.slug}`,
    role: seeding ? 'seeder' : torrent.complete ? 'unknown' : 'leecher',
    ours: true,
    name: host.slug,
    region: host.region || null,
    address: host.peerIp && port ? at({ ip: host.peerIp, port }) : null,
    hostname: null,
    client: 'torlink',
    progress: Math.floor(torrent.progress),
    connections: torrent.peers,
    downloadSpeed: torrent.complete ? null : torrent.speed,
    uploaded: torrent.uploaded ?? null,
    seedUntil: seeding ? until : null,
    note: seeding ? null : torrent.complete ? 'Has all of it, not seeding' : torrent.status === 'downloading' ? null : torrent.status,
  };
}

export async function findPeers(target: PeerTarget, deps: PeerDeps): Promise<PeerReport> {
  const infohash = target.infohash.toLowerCase();
  const hosts = await deps.hosts();
  const boxes = await Promise.all(
    hosts.map(async (host) => {
      const client = deps.box(host);
      if (!client) return null;
      const [torrents, network] = await Promise.all([client.status(), client.network()]);
      return { host, torrent: torrents?.get(infohash) ?? null, down: torrents === null, port: network?.peerPort ?? null };
    })
  );
  const asked = boxes.flatMap((box) => (box ? [box] : []));
  const peers = asked.flatMap((box) => (box.torrent ? [boxPeer(box.host, box.port, box.torrent)] : []));
  const report: PeerReport = {
    fetchedAt: deps.now().toISOString(),
    peers,
    boxesDown: asked.filter((box) => box.down).map((box) => box.host.slug),
    swarmAsked: false,
    trackersAsked: 0,
    trackersAnswered: 0,
    notShown: 0,
  };
  if (!(await deps.ourTorrent(infohash))) return report;

  const lists = await Promise.all(target.trackers.map((tracker) => deps.announce(tracker, infohash)));
  report.swarmAsked = true;
  report.trackersAsked = lists.length;
  report.trackersAnswered = lists.filter((list) => list !== null).length;

  const ourIps = new Set(hosts.flatMap((host) => (host.peerIp ? [host.peerIp] : [])));
  const found = new Map<string, Endpoint>();
  for (const peer of lists.flatMap((list) => list ?? [])) {
    if (!(peer.port > 0 && peer.port < 65536) || !deps.isPublic(peer.ip)) continue;
    // Ourselves, asking this question.
    if (ourIps.has(peer.ip) && peer.port === ASKING_PORT) continue;
    found.set(at(peer), peer);
  }
  // A box that answered has said more about itself than the wire would.
  for (const box of asked) if (box.host.peerIp && box.port) found.delete(at({ ip: box.host.peerIp, port: box.port }));

  const strangers = [...found.values()];
  report.notShown = Math.max(0, strangers.length - MAX_PROBES);
  peers.push(
    ...(await pooled(strangers.slice(0, MAX_PROBES), PROBES_AT_ONCE, async (peer): Promise<Peer> => {
      const [probe, hostname] = await Promise.all([deps.probe(peer, infohash, target.pieces), deps.hostname(peer.ip)]);
      const ours = ourIps.has(peer.ip);
      return {
        key: at(peer),
        role: probe?.progress === 100 ? 'seeder' : probe && target.pieces > 0 ? 'leecher' : 'unknown',
        ours,
        name: ours ? 'One of our addresses' : null,
        region: null,
        address: at(peer),
        hostname,
        client: probe?.client ?? null,
        progress: probe?.progress ?? null,
        ...nobody,
        note: probe ? (probe.progress === null ? 'Did not say what it has' : null) : 'Listed by a tracker, did not answer',
      };
    }))
  );
  return report;
}

/** For a viewer who is not an admin: which boxes are ours, but nobody's full address. */
export function withoutAddresses(report: PeerReport): PeerReport {
  return {
    ...report,
    boxesDown: [],
    peers: report.peers.map((peer, index) => ({
      ...peer,
      key: String(index),
      name: peer.ours ? 'BitTorrented seedbox' : null,
      address: peer.ours || !peer.address ? null : maskAddress(peer.address),
      hostname: null,
    })),
  };
}

export function maskAddress(address: string): string {
  const six = /^\[([^\]]+)\]/.exec(address)?.[1];
  if (six) return `${six.split(':').slice(0, 2).join(':')}:…`;
  return `${address.split(':')[0]?.split('.').slice(0, 2).join('.')}.…`;
}
