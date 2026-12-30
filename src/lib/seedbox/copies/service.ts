/**
 * Every torrent one of our seedboxes seeds, all of them seed.
 *
 * Anthony, 2026-12-30: "torrent seeds should propagate to all nodes that allow
 * seeding automatically, including in our monthly rental or whatever the user
 * is paying, or if we upload to our own seedboxes for free ... all seedboxes
 * should seed it". This replaces the earlier rule of one physical copy each.
 *
 * What is wanted everywhere is read from what already says so: a lease the
 * house holds, a renter's finished torrent, a free upload to the pool. A
 * torrent somebody merely downloaded to a box is none of those and stays put.
 *
 * A pass compares that with what each box reports and closes the gap: a box
 * without the torrent is told to add it and copies it over BitTorrent from one
 * that has it. Nothing is remembered between passes but the seedbox_copies
 * rows, so a box that was down, or is added later, catches up by itself.
 *
 * What it will not do:
 *   - delete anything it did not put there itself;
 *   - fill a box: copies take at most half of what the box's row says is free,
 *     the rest being for work that has to land there;
 *   - hold up that work: one unfinished copy per box, since torlink only runs a
 *     few downloads at once and queues the rest;
 *   - add a torrent over files of the same name: torlink has one download
 *     directory, so it would overwrite them.
 *
 * Renters pay for the torrent once, on the host in their row. Copies are ours.
 */
import { DEFAULT_MAGNET_TRACKERS } from '@/lib/seedbox/magnet-input';
import { magnetFor } from '@/lib/seedbox/torrent-file';
import type { RentalHost } from '../rental/hosts';
import type { RentalRepo } from '../rental/repository';
import type { SizedTree, TorlinkAction, TorlinkTorrent } from '../rental/torlink';
import type { CopyRepo, CopyRow, CopyState, Wanted } from './repository';

const HOUR = 3_600_000;
/** The share of a box's stated free space copies may use. */
export const COPY_SHARE = 0.5;
/** A copy that has nothing at all after this long is taken off, so it does not hold the box's one slot. */
export const STALL_MS = 6 * HOUR;
/** One that started and never finished gives the slot up too, eventually. */
export const GIVE_UP_MS = 7 * 24 * HOUR;
export const RETRY_MS = 6 * HOUR;
/** A box can list nothing for a moment while its daemon starts. Only this much absence means "somebody removed it". */
export const GONE_MS = HOUR / 2;

export interface CopyTorlink {
  status(): Promise<Map<string, TorlinkTorrent> | null>;
  tree(name: string): Promise<SizedTree | null>;
  add(magnet: string): Promise<{ ok: boolean; message: string; duplicate?: boolean }>;
  addTorrent(torrentBase64: string, options?: { forever?: boolean }): Promise<{ ok: boolean; message: string; duplicate?: boolean }>;
  control(infohash: string, action: TorlinkAction, options?: { forever?: boolean }): Promise<boolean>;
  fetchFile(path: string, options: { method: 'GET' | 'HEAD' }): Promise<Response | null>;
}

export interface CopyDeps {
  repo: CopyRepo;
  hosts(): Promise<RentalHost[]>;
  /** Live leases, for the disk they use and because the house sets their seed limits itself. */
  leases(): Promise<{ hostId: string; infohash: string; measuredBytes: number | null }[]>;
  rented: Pick<RentalRepo, 'listLiveTorrents'>;
  torlink(host: RentalHost): CopyTorlink | null;
  now(): Date;
}

export interface CopySummary {
  boxes: number;
  wanted: number;
  added: number;
  removed: number;
  /** Boxes that should have a torrent and cannot take it now: no room, or the name is taken. */
  noRoom: number;
  nameTaken: number;
  errors: string[];
}

interface Box {
  host: RentalHost;
  client: CopyTorlink;
  listed: Map<string, TorlinkTorrent>;
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export function createCopyService(deps: CopyDeps) {
  const { repo } = deps;

  async function run(): Promise<CopySummary> {
    const summary: CopySummary = { boxes: 0, wanted: 0, added: 0, removed: 0, noRoom: 0, nameTaken: 0, errors: [] };
    const at = deps.now();
    const guard = async (what: string, work: () => Promise<void>): Promise<void> => {
      try {
        await work();
      } catch (error) {
        summary.errors.push(`${what}: ${message(error)}`);
      }
    };

    // All of it or nothing: with part of the picture a wanted torrent would look unwanted.
    const [wanted, rows, leases, hosts] = await Promise.all([repo.listWanted(), repo.listCopies(), deps.leases(), deps.hosts()]);
    summary.wanted = wanted.length;
    const wantedHashes = new Set(wanted.map((item) => item.infohash));

    const asked = await Promise.all(
      hosts
        .filter((host) => host.active)
        .map(async (host): Promise<Box | null> => {
          const client = deps.torlink(host);
          const listed = client ? await client.status().catch(() => null) : null;
          return client && listed ? { host, client, listed } : null;
        })
    );
    const boxes = asked.filter((box): box is Box => box !== null);
    summary.boxes = boxes.length;

    const known = new Map(rows.map((row) => [`${row.hostId}:${row.infohash}`, row]));
    const rowOf = (box: Box, infohash: string): CopyRow | undefined => known.get(`${box.host.id}:${infohash}`);
    const put = async (box: Box, infohash: string, state: CopyState, change: Partial<CopyRow> = {}): Promise<void> => {
      const before = rowOf(box, infohash);
      const row: CopyRow = {
        hostId: box.host.id,
        infohash,
        sizeBytes: before?.sizeBytes ?? 0,
        missingSince: null,
        stateAt: before?.state === state ? before.stateAt : at.toISOString(),
        ...change,
        state,
      };
      await repo.putCopy(row);
      known.set(`${row.hostId}:${infohash}`, row);
    };

    // 1. Take off what is no longer wanted. First, so its room can be used below.
    for (const row of rows) {
      if (wantedHashes.has(row.infohash)) continue;
      const box = boxes.find((candidate) => candidate.host.id === row.hostId);
      await guard(`${row.infohash} on ${box?.host.slug ?? row.hostId}`, async () => {
        const ours = row.state === 'copy' || row.state === 'failed';
        // A box that did not answer keeps its row, so the copy is not forgotten on it.
        if (ours && !box) return;
        if (await repo.isWanted(row.infohash)) return;
        if (ours && box?.listed.has(row.infohash)) {
          if (await repo.isPersonal(row.infohash)) {
            // A member added the same torrent to a box of theirs. Leave the files; the daemon's own limit applies again.
            await box.client.control(row.infohash, 'seed-time');
          } else {
            if (!(await box.client.control(row.infohash, 'delete'))) return;
            box.listed.delete(row.infohash);
            summary.removed += 1;
          }
        }
        await repo.dropCopy(row.hostId, row.infohash);
        known.delete(`${row.hostId}:${row.infohash}`);
      });
    }

    // 2. Put what is wanted on every box.
    const sizes = new Map<string, number | null>();
    for (const item of wanted) {
      const sources = boxes.filter((box) => box.listed.get(item.infohash)?.complete);
      for (const box of boxes) {
        await guard(`${item.infohash} on ${box.host.slug}`, () => settle(item, box, sources));
      }
    }
    return summary;

    async function settle(item: Wanted, box: Box, sources: Box[]): Promise<void> {
      const { infohash } = item;
      const entry = box.listed.get(infohash);
      const row = rowOf(box, infohash);
      const age = row ? at.getTime() - Date.parse(row.stateAt) : 0;

      if (entry) {
        if (row?.state === 'failed') await put(box, infohash, 'copy'); // it had got through after all
        else if (row?.state === 'gone' || (!row && item.why === 'kept')) await put(box, infohash, 'present');
        else if (row?.missingSince) await put(box, infohash, row.state);

        if (entry.complete) {
          // The house sets, and is judged on, the limit of a torrent it holds a lease for on this box.
          if (leases.some((lease) => lease.hostId === box.host.id && lease.infohash === infohash)) return;
          if (entry.seedTimeMs !== 0) await box.client.control(infohash, 'seed-time', { forever: true });
          if (entry.status !== 'seeding') await box.client.control(infohash, 'start-seed');
          return;
        }
        if (row?.state === 'copy' && ((entry.progress === 0 && age > STALL_MS) || age > GIVE_UP_MS)) {
          if (await box.client.control(infohash, 'delete')) {
            box.listed.delete(infohash);
            await put(box, infohash, 'failed');
          }
        }
        return;
      }

      if (item.why === 'kept' && row) {
        if (row.state === 'gone') return;
        if (row.state === 'copy' || row.state === 'present') {
          if (!row.missingSince) await put(box, infohash, row.state, { missingSince: at.toISOString() });
          else if (at.getTime() - Date.parse(row.missingSince) > GONE_MS) await put(box, infohash, 'gone');
          return;
        }
      }
      if (row?.state === 'failed' && age < RETRY_MS) return;

      const source = sources[0];
      const name = source?.listed.get(infohash)?.name;
      if (!source || !name) return; // nobody has all of it yet
      const unfinished = [...box.listed.values()].some((other) => !other.complete && rowOf(box, other.infohash)?.state === 'copy');
      if (unfinished) return;

      if (!sizes.has(infohash)) {
        const tree = await source.client.tree(name);
        sizes.set(infohash, tree && !tree.truncated && tree.totalBytes > 0 ? tree.totalBytes : null);
      }
      const size = sizes.get(infohash);
      if (!size) return;
      if (!(await hasRoom(box, infohash, size))) {
        summary.noRoom += 1;
        return;
      }
      const wantedName = name.toLowerCase();
      const clash = [...box.listed.values()].some((other) => other.name?.toLowerCase() === wantedName);
      if (clash || (await box.client.fetchFile(name, { method: 'HEAD' }))?.status !== 404) {
        summary.nameTaken += 1;
        return;
      }

      // The row first: a copy we started and lost track of could never be taken off again.
      await put(box, infohash, 'copy', { sizeBytes: size, stateAt: at.toISOString() });
      const torrent = await repo.torrentFor(infohash);
      const sent = torrent
        ? await box.client.addTorrent(torrent, { forever: true })
        : await box.client.add(magnetFor({ infoHash: infohash, name, trackers: [...DEFAULT_MAGNET_TRACKERS] }));
      if (!sent.ok) {
        await put(box, infohash, 'failed');
        throw new Error(sent.message);
      }
      if (sent.duplicate) {
        // It arrived by another hand since the box was asked, so it is not ours to delete.
        await put(box, infohash, 'present');
        return;
      }
      box.listed.set(infohash, { infohash, name, status: 'downloading', progress: 0, peers: 0, speed: 0, complete: false });
      summary.added += 1;
    }

    /** Room for one more copy, from what the box's row says is free. A box that states nothing gets none. */
    async function hasRoom(box: Box, infohash: string, size: number): Promise<boolean> {
      if (box.host.freeGb === null) return false;
      const free = box.host.freeGb * 1e9;
      let copies = 0;
      for (const row of known.values()) {
        if (row.hostId === box.host.id && row.state === 'copy' && row.infohash !== infohash) copies += row.sizeBytes;
      }
      if (copies + size > free * COPY_SHARE) return false;
      let work = 0;
      for (const lease of leases) {
        if (lease.hostId !== box.host.id) continue;
        if (lease.measuredBytes === null) return false; // still arriving, size not known here: wait for it
        work += lease.measuredBytes;
      }
      for (const row of await deps.rented.listLiveTorrents(box.host.id)) work += row.sizeBytes ?? 0;
      return copies + size + work <= free;
    }
  }

  let running: Promise<CopySummary> | null = null;
  /** One pass. Calls that overlap share it. */
  function tick(): Promise<CopySummary> {
    running ??= run().finally(() => {
      running = null;
    });
    return running;
  }

  return { tick };
}
