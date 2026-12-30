/**
 * Seeding your own files on your own seedboxes: free, and with no time limit.
 *
 * Hiring a seeder (src/lib/openswarm) is for paying somebody else's box to hold
 * a torrent. A member with their own box connected has no one to pay (Anthony,
 * 2026-12-29: "if i'm an owner and creating a torrent file i don't need to pay
 * to seed on my own box, just make it seed 24/7 no timeout"). So this is the
 * same upload (src/lib/openswarm/uploads, torlink's /upload API) with the
 * market taken out: no offer, no payment, no lease.
 *
 * Two things differ from a hired upload.
 *
 * No time limit. Our daemons stop a torrent two hours after it finishes unless
 * it carries its own limit, and a lease's limit is its term. Here the limit is
 * zero, which torlink reads as "never stop", because the box is the owner's
 * and how long it seeds is theirs to say.
 *
 * Every box, not one (the same day: "let me seed it on all my nodes so it has
 * seeders"). The files are uploaded ONCE, to one box. Every other box the
 * account may use is then handed the .torrent, also with no limit, and copies
 * the data from the first over BitTorrent, at whatever speed the boxes have
 * between them instead of the member's own uplink.
 *
 * That only works if the first box can be reached by peers, and for one evening
 * it could not: every daemon listened on a random port its firewall did not
 * allow, the boxes sat at zero percent, and the page was changed to upload to
 * each box in turn. Anthony then spent an hour sending 193 MB at 100 KB/s to
 * the first of five boxes and reasonably believed it was seeded. The daemons
 * now run with a fixed peer port (51413) that the firewalls allow, and the same
 * hand-over was measured working: 20 MB on a second box 45 seconds after the
 * first finished. A box behind a firewall we do not control (one pool host is)
 * still gets its copy, because it dials out. The pool rule of one copy per
 * torrent is about what renters pay for; this is the owner asking for copies.
 *
 * Whose boxes. A member's own connected seedboxes that have an HTTP API (the
 * upload needs torlink's, an SSH-only box cannot take one). An admin also gets
 * every active host of our own pool, which is theirs. Nobody else reaches the
 * pool from here.
 *
 * Nothing is stored about an upload on our side: the box keeps the .torrent
 * and says how much of each file it holds, and making the torrent again from
 * the same files gives the same infohash, which is how one is picked back up.
 */
import { requireAdminUser } from '@/lib/admin';
import { indexSeededTorrent } from '@/lib/torrent-index/seeded-here';
import { loadAllSeedboxes, type LoadedSeedbox } from './account-config';
import type { SeedboxHttpConfig } from './config';
import { supabaseCopyRepo } from './copies/repository';
import { supabaseLocationRepo, type LocationRepo } from './locations';
import { connectHost, processEnv, type RentalHost } from './rental/hosts';
import { supabaseRentalRepo } from './rental/repository';
import { TorlinkClient, type TorlinkTorrent, type UploadAnswer, type UploadFile, type UploadListing } from './rental/torlink';
import { magnetFor, readTorrent, torrentSizeBytes } from './torrent-file';

/** What the browser sends per request (the same as a hired upload). */
export const CHUNK_BYTES = 4 * 1024 * 1024;
export const MAX_CHUNK_BYTES = 8 * 1024 * 1024;
/** The host takes a .torrent inside a JSON body capped at 1 MiB, base64 included. */
export const MAX_TORRENT_BYTES = 700 * 1024;

export class OwnSeedError extends Error {
  constructor(
    message: string,
    readonly status = 400
  ) {
    super(message);
    this.name = 'OwnSeedError';
  }
}

/** A box the account may seed on. `id` is `own-<seedbox id>` or `pool-<host id>`. */
export interface SeedTarget {
  id: string;
  label: string;
  kind: 'own' | 'pool';
  /** The account seedbox behind an `own` target, for the account's list of where its torrents are. */
  seedboxId: string | null;
  http: SeedboxHttpConfig;
}

/** The part of TorlinkClient this speaks. */
export interface OwnSeedTorlink {
  status(): Promise<Map<string, TorlinkTorrent> | null>;
  uploadOpen(torrentBase64: string): Promise<UploadAnswer<UploadListing>>;
  uploadStatus(infohash: string): Promise<UploadAnswer<UploadListing>>;
  uploadPut(infohash: string, index: number, offset: number, bytes: ArrayBuffer): Promise<UploadAnswer<{ have: number }>>;
  uploadFinish(infohash: string, options?: { forever?: boolean }): Promise<UploadAnswer<{ outcome: string }>>;
  addTorrent(torrentBase64: string, options?: { forever?: boolean }): Promise<{ ok: boolean; message: string; duplicate?: boolean }>;
  network(): Promise<{ online: boolean; peerPort: number | null; incoming: number } | null>;
  control(infohash: string, action: 'seed-time' | 'start-seed', options?: { forever?: boolean }): Promise<boolean>;
}

export interface OwnSeedDeps {
  loadSeedboxes(accountId: string): Promise<LoadedSeedbox[]>;
  isAdmin(accountId: string): Promise<boolean>;
  /** Our own pool's hosts, reachable ones only. */
  poolTargets(): Promise<SeedTarget[]>;
  torlink(target: SeedTarget): OwnSeedTorlink;
  locations: Pick<LocationRepo, 'put'>;
  /**
   * List a torrent one of OUR boxes now seeds in the index, marked "seeded by
   * BitTorrented" (src/lib/torrent-index/seeded-here.ts). Only ever called for a
   * pool host: a member's own box is not ours, and what is on it is not ours to list.
   */
  indexSeeded?(input: { torrentBase64: string; accountId: string | null }): Promise<unknown>;
  /** Remember a torrent uploaded to our pool, so boxes that miss it now get it later (./copies). Pool only, like the index. */
  keep?(input: { infohash: string; accountId: string | null; name: string | null; torrentBase64: string }): Promise<void>;
}

/** One box and what it says about the torrent. */
export interface Seeder {
  label: string;
  /** `seeding`, `fetching` (copying it from another box), `waiting` (added, no data yet), `absent` or `unreachable`. */
  status: 'seeding' | 'fetching' | 'waiting' | 'absent' | 'unreachable';
  /** 0 to 100. */
  progress: number;
  peers: number;
}

/** One box and everything on it, for the status page. */
export interface BoxOverview {
  id: string;
  label: string;
  kind: 'own' | 'pool';
  /** False when the box's torlink did not answer. */
  reachable: boolean;
  /** The port it takes peers on, when it is listening. */
  peerPort: number | null;
  /** Peers that connected IN since the daemon started; null when it could not be asked. */
  incomingPeers: number | null;
  seeding: number;
  torrents: { infohash: string; name: string | null; status: string; progress: number; peers: number; complete: boolean; noTimeLimit: boolean }[];
}

/** What the upload panel reads: the shape of a hired upload's view, plus who else is seeding. */
export interface OwnSeedView {
  infohash: string;
  magnet: string;
  name: string | null;
  totalBytes: number;
  blocked: { code: string; text: string } | null;
  state: UploadListing['state'] | null;
  progress: number;
  files: UploadFile[];
  where: string | null;
  chunkBytes: number;
  /** Every box the account may use, the upload's own first. Empty until it is seeding. */
  seeders: Seeder[];
}

function refusal(answer: { status: number; error: string }): string {
  if (answer.status === 0) return 'That seedbox did not answer. Try again in a minute.';
  if (answer.status === 507) return 'That seedbox does not have room for this.';
  if (answer.status === 404) return 'That seedbox runs a torlink from before uploads (it needs 1.13.1 or newer). Update torlink on it.';
  if (answer.status === 401) return 'That seedbox refused our token. Check its connection in Setup.';
  return `That seedbox refused: ${answer.error}.`;
}

/** The torrent a request carries, checked, or a refusal a person can read. */
function readPosted(torrentBase64: unknown): { base64: string; infohash: string; name: string; trackers: string[]; size: number } {
  if (typeof torrentBase64 !== 'string' || !torrentBase64.trim()) throw new OwnSeedError('Make the torrent first');
  if (torrentBase64.length > Math.ceil(MAX_TORRENT_BYTES / 3) * 4 + 16) {
    throw new OwnSeedError('That torrent is too large to hand to a seedbox: pick fewer files');
  }
  const bytes = Buffer.from(torrentBase64, 'base64');
  const torrent = readTorrent(bytes);
  const size = torrent ? torrentSizeBytes(bytes) : null;
  if (!torrent || size === null) throw new OwnSeedError('That could not be read as a .torrent');
  return { base64: bytes.toString('base64'), infohash: torrent.infoHash, name: torrent.name, trackers: torrent.trackers, size };
}

export function createOwnSeedService(deps: OwnSeedDeps) {
  /** Every box this account may seed on: its own first, then (for an admin) the pool. */
  async function targetsFor(accountId: string): Promise<SeedTarget[]> {
    const admin = await deps.isAdmin(accountId);
    let own: SeedTarget[] = [];
    try {
      own = (await deps.loadSeedboxes(accountId))
        .filter((box) => box.config.http !== null)
        .map((box) => ({
          id: `own-${box.id}`,
          label: box.name || 'Your seedbox',
          kind: 'own' as const,
          seedboxId: box.id,
          http: box.config.http as SeedboxHttpConfig,
        }));
    } catch (error) {
      // A locked vault hides an admin's own boxes, not the pool: its tokens are
      // the site's. Anyone else has nothing without their boxes, and is told why.
      if (!admin) throw error;
    }
    return admin ? [...own, ...(await deps.poolTargets())] : own;
  }

  async function target(accountId: string, targetId: string): Promise<{ chosen: SeedTarget; all: SeedTarget[] }> {
    const all = await targetsFor(accountId);
    const chosen = all.find((candidate) => candidate.id === targetId);
    // Somebody else's box answers exactly like one that does not exist.
    if (!chosen) throw new OwnSeedError('No such seedbox on this account', 404);
    return { chosen, all };
  }

  /** What every box says about the torrent, the upload's own box first. */
  async function seedersOf(infohash: string, chosen: SeedTarget, all: SeedTarget[]): Promise<Seeder[]> {
    const ordered = [chosen, ...all.filter((candidate) => candidate.id !== chosen.id)];
    return Promise.all(
      ordered.map(async (box): Promise<Seeder> => {
        const listed = await deps.torlink(box).status();
        if (!listed) return { label: box.label, status: 'unreachable', progress: 0, peers: 0 };
        const entry = listed.get(infohash);
        if (!entry) return { label: box.label, status: 'absent', progress: 0, peers: 0 };
        if (entry.complete) return { label: box.label, status: entry.status === 'seeding' ? 'seeding' : 'waiting', progress: 100, peers: entry.peers };
        return { label: box.label, status: entry.progress > 0 ? 'fetching' : 'waiting', progress: entry.progress, peers: entry.peers };
      })
    );
  }

  function toView(listing: UploadListing, chosen: SeedTarget, trackers: string[], seeders: Seeder[]): OwnSeedView {
    return {
      infohash: listing.infohash,
      magnet: magnetFor({ infoHash: listing.infohash, name: listing.name, trackers }),
      name: listing.name || null,
      totalBytes: listing.totalBytes,
      blocked: null,
      state: listing.state,
      progress: listing.progress,
      files: listing.files,
      where: chosen.label,
      chunkBytes: CHUNK_BYTES,
      seeders,
    };
  }

  /**
   * Start, or pick back up, an upload of this torrent on ONE box: the one
   * named. The page asks for each box in turn. Registering again on a box that
   * already knows the upload answers with how much of each file it holds,
   * which is how an upload is resumed.
   */
  async function open(accountId: string, torrentBase64: unknown, targetId?: unknown): Promise<{ targetId: string; view: OwnSeedView }> {
    const torrent = readPosted(torrentBase64);
    const all = await targetsFor(accountId);
    if (all.length === 0) {
      throw new OwnSeedError('No seedbox with an HTTP API is connected to this account. Add one in Seedboxes, Setup.', 403);
    }
    const box = typeof targetId === 'string' ? all.find((candidate) => candidate.id === targetId) : all[0];
    if (!box) throw new OwnSeedError('No such seedbox on this account', 404);
    const listing = await deps.torlink(box).uploadOpen(torrent.base64);
    if (!listing.ok) throw new OwnSeedError(refusal(listing), listing.status === 507 ? 507 : 502);
    const seeders = listing.value.state === 'open' ? [] : await seedersOf(torrent.infohash, box, all);
    return { targetId: box.id, view: toView(listing.value, box, torrent.trackers, seeders) };
  }

  /** Where the upload stands, and once it seeds, which other boxes have it. */
  async function view(accountId: string, targetId: string, infohash: string): Promise<OwnSeedView> {
    const { chosen, all } = await target(accountId, targetId);
    const listing = await deps.torlink(chosen).uploadStatus(infohash);
    if (!listing.ok) {
      if (listing.status === 404) throw new OwnSeedError('No such upload on that seedbox', 404);
      throw new OwnSeedError(refusal(listing), 502);
    }
    const seeders = listing.value.state === 'open' ? [] : await seedersOf(infohash, chosen, all);
    // The magnet carries no trackers here (nothing is stored on our side); the page keeps the one it made.
    return toView(listing.value, chosen, [], seeders);
  }

  async function putChunk(
    accountId: string,
    targetId: string,
    infohash: string,
    index: number,
    offset: number,
    bytes: ArrayBuffer
  ): Promise<{ ok: true; have: number } | { ok: false; status: number; error: string; have?: number }> {
    if (!Number.isInteger(index) || index < 0) throw new OwnSeedError('No such file in this torrent', 404);
    if (!Number.isSafeInteger(offset) || offset < 0) throw new OwnSeedError('A chunk starts at a whole number of bytes');
    if (bytes.byteLength === 0) throw new OwnSeedError('That chunk is empty');
    if (bytes.byteLength > MAX_CHUNK_BYTES) throw new OwnSeedError('That chunk is too large', 413);
    const { chosen } = await target(accountId, targetId);
    const sent = await deps.torlink(chosen).uploadPut(infohash, index, offset, bytes);
    if (sent.ok) return { ok: true, have: sent.value.have };
    if (sent.status === 409 || sent.status === 413 || sent.status === 404) {
      return { ok: false, status: sent.status, error: sent.error, ...(sent.have !== undefined ? { have: sent.have } : {}) };
    }
    throw new OwnSeedError(refusal(sent), sent.status === 507 ? 507 : 502);
  }

  /**
   * Every file is on the box: seed it there with no time limit, then hand the
   * .torrent to every other box, also with no limit, to copy from this one. A
   * box that already had the torrent keeps it, gets the limit, and is started
   * again if it had stopped. One box failing to take it does not undo the
   * others; the view says where each stands.
   */
  async function finish(accountId: string, targetId: string, infohash: string, torrentBase64: unknown): Promise<OwnSeedView> {
    const { chosen, all } = await target(accountId, targetId);
    const torrent = readPosted(torrentBase64);
    if (torrent.infohash !== infohash) throw new OwnSeedError('That .torrent is a different torrent from the one being uploaded');

    const client = deps.torlink(chosen);
    const added = await client.uploadFinish(infohash, { forever: true });
    if (!added.ok) {
      if (added.status === 409) throw new OwnSeedError('Not every file is fully uploaded yet', 409);
      throw new OwnSeedError(refusal(added), 502);
    }
    // A torrent the box had already finished keeps whatever limit it had: say it again.
    if (added.value.outcome === 'duplicate') {
      await client.control(infohash, 'seed-time', { forever: true });
      await client.control(infohash, 'start-seed');
    }

    if (chosen.seedboxId) {
      await deps.locations
        .put({ accountId, infohash, seedboxId: chosen.seedboxId, name: torrent.name || null })
        .catch((error: unknown) => {
          console.error('[seedbox] could not record where an uploaded torrent went', error instanceof Error ? error.message : error);
        });
    }

    const others = all.filter((box) => box.id !== chosen.id);
    await Promise.all(
      others.map(async (box) => {
        const other = deps.torlink(box);
        const sent = await other.addTorrent(torrent.base64, { forever: true });
        if (sent.ok && sent.duplicate) {
          await other.control(infohash, 'seed-time', { forever: true });
          await other.control(infohash, 'start-seed');
        }
      })
    );

    // On one of OUR boxes now, whether it was uploaded there or handed there.
    if ([chosen, ...others].some((box) => box.kind === 'pool') && deps.indexSeeded) {
      // The upload stands whether or not the index takes it.
      await deps.indexSeeded({ torrentBase64: torrent.base64, accountId }).catch((error: unknown) => {
        console.error('[seedbox] could not index a torrent seeded on the pool', error instanceof Error ? error.message : error);
      });
    }

    if ([chosen, ...others].some((box) => box.kind === 'pool') && deps.keep) {
      await deps.keep({ infohash, accountId, name: torrent.name || null, torrentBase64: torrent.base64 }).catch((error: unknown) => {
        console.error('[seedbox] could not record a torrent to keep on the pool', error instanceof Error ? error.message : error);
      });
    }

    const listing = await client.uploadStatus(infohash);
    if (!listing.ok) throw new OwnSeedError(refusal(listing), 502);
    return toView(listing.value, chosen, torrent.trackers, await seedersOf(infohash, chosen, all));
  }

  /**
   * Every box the account may use and what is on it: the page that answers
   * "where are my seedboxes, and what is each one doing". A box that does not
   * answer is listed as such instead of being left out.
   */
  async function overview(accountId: string): Promise<BoxOverview[]> {
    const all = await targetsFor(accountId);
    return Promise.all(
      all.map(async (box): Promise<BoxOverview> => {
        const client = deps.torlink(box);
        const [listed, net] = await Promise.all([client.status(), client.network()]);
        const torrents = listed
          ? [...listed.values()].map((entry) => ({
              infohash: entry.infohash,
              name: entry.name,
              status: entry.status,
              progress: entry.progress,
              peers: entry.peers,
              complete: entry.complete,
              // A torrent's own limit of zero is "never stop"; no limit of its own means the daemon's default.
              noTimeLimit: entry.seedTimeMs === 0,
            }))
          : [];
        return {
          id: box.id,
          label: box.label,
          kind: box.kind,
          reachable: listed !== null,
          peerPort: net?.peerPort ?? null,
          incomingPeers: net ? net.incoming : null,
          seeding: torrents.filter((entry) => entry.complete && entry.status === 'seeding').length,
          torrents,
        };
      })
    );
  }

  return { targetsFor, open, view, putChunk, finish, overview };
}

export type OwnSeedService = ReturnType<typeof createOwnSeedService>;

/** Two pool hosts can share a city, so the label carries the host's own short name too. */
const regionLabel = (host: RentalHost): string => `${host.region || host.label} (${host.slug})`;

let service: OwnSeedService | null = null;

/** The service wired to the account's real boxes and our real pool. */
export function ownSeed(): OwnSeedService {
  if (!service) {
    const fetchImpl: typeof fetch = (...args) => fetch(...args);
    service = createOwnSeedService({
      loadSeedboxes: loadAllSeedboxes,
      isAdmin: requireAdminUser,
      poolTargets: async () =>
        (await supabaseRentalRepo.listHosts()).flatMap((host): SeedTarget[] => {
          const conn = connectHost(host, processEnv);
          return conn ? [{ id: `pool-${host.id}`, label: regionLabel(host), kind: 'pool', seedboxId: null, http: conn.http }] : [];
        }),
      // The upload calls use only the add-API; the file server half is never asked.
      torlink: (target) => new TorlinkClient({ http: target.http, files: { baseUrl: target.http.baseUrl, auth: { kind: 'none' } } }, fetchImpl),
      locations: supabaseLocationRepo,
      indexSeeded: indexSeededTorrent,
      keep: supabaseCopyRepo.keep,
    });
  }
  return service;
}
