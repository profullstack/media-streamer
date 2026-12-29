/**
 * Sending a torrent's files to the seedbox that is paid to seed it.
 *
 * Hiring a seeder (../hire.ts) always assumed a swarm: our seedbox is handed a
 * magnet and fetches the data from whoever has it. A torrent the member made
 * from their own files a minute ago (src/lib/torrent-create) has nobody. This
 * is the other way in: the member who owns a PAID request sends the files
 * through the site to one of our hosts, and the host adds the torrent over
 * them, checks every piece and seeds.
 *
 * The rules, all enforced here and not in the page:
 *
 *   - only the account whose key signed the offer, and to anyone else the offer
 *     answers exactly like one that does not exist;
 *   - only once it is paid for and while its term runs: nothing lands on our
 *     disks for a request nobody has paid for (Anthony, 2026-12-29: "i can pay
 *     for that with swarm");
 *   - only what our seedboxes would seed anyway (./house/policy.ts);
 *   - only into the files the request's own .torrent names, which the host
 *     enforces byte for byte (torlink's /upload).
 *
 * Which host. Bytes sent to one box are no use on another, so an upload is
 * tied to a host the first time it is asked about and stays there: the host
 * the house already placed the lease on, else the host an earlier upload of
 * the same torrent went to, else a host that already holds the torrent, else
 * the next live host in the house's own round robin that will take it. The
 * house seeder asks this table before it places a lease (chooseHost), so a
 * lease taken after the files arrived lands on the box that has them.
 *
 * Everything outside this file is injected, as in ../house/seeder.ts.
 */
import { createHealthProbe } from '@/lib/seedbox/rental/health';
import { connectHost, processEnv, type EnvReader, type RentalHost } from '@/lib/seedbox/rental/hosts';
import { supabaseRentalRepo, type RentalTorrent } from '@/lib/seedbox/rental/repository';
import { TorlinkClient, type UploadAnswer, type UploadFile, type UploadListing } from '@/lib/seedbox/rental/torlink';
import { magnetFor, readTorrent, torrentSizeBytes } from '@/lib/seedbox/torrent-file';
import { indexSeededTorrent } from '@/lib/torrent-index/seeded-here';
import { requesterPublicKey } from '../account-key';
import { housePolicy } from '../house/policy';
import { supabaseHouseRepo, type HouseLease } from '../house/repository';
import { SEED_MARGIN_HOURS } from '../house/seeder';
import { HubError, getAttestation, getOffer } from '../service';
import type { Attestation, Offer } from '../types';
import { supabaseUploadRepo, type UploadRepo, type UploadRow } from './repository';

/** What the browser sends per request. Well under every body limit on the way (nginx 100 MB, Next's proxy 10 MB). */
export const CHUNK_BYTES = 4 * 1024 * 1024;
/** The most one request may carry: a little slack over the chunk size, never a whole file. */
export const MAX_CHUNK_BYTES = 8 * 1024 * 1024;
/**
 * The largest .torrent kept for an upload. The host takes it inside a JSON body
 * capped at 1 MiB with base64 on top, so anything larger could never be handed over.
 */
export const MAX_UPLOAD_TORRENT_BYTES = 700 * 1024;
/** The same 5 percent the house allows a torrent to be over its offer (house/seeder.ts). */
const OVERSIZE_PERCENT = 5;

/** The part of TorlinkClient an upload speaks. */
export interface UploadTorlink {
  uploadOpen(torrentBase64: string): Promise<UploadAnswer<UploadListing>>;
  uploadStatus(infohash: string): Promise<UploadAnswer<UploadListing>>;
  uploadPut(infohash: string, index: number, offset: number, bytes: ArrayBuffer): Promise<UploadAnswer<{ have: number }>>;
  uploadFinish(infohash: string, options?: { seedTimeSeconds?: number }): Promise<UploadAnswer<{ outcome: string }>>;
}

export interface UploadDeps {
  hub: {
    getOffer(id: string): Promise<Offer | null>;
    getAttestation(id: string): Promise<Attestation | null>;
  };
  /** The account's requester key, or null before its first request. */
  publicKeyOf(accountId: string): Promise<string | null>;
  repo: UploadRepo;
  house: {
    listByOffer(offerId: string): Promise<HouseLease[]>;
    listHeldByInfohash(infohash: string): Promise<HouseLease[]>;
    lastPlacedHostId(): Promise<string | null>;
  };
  pool: {
    listHosts(): Promise<RentalHost[]>;
    listLiveTorrentsByInfohash(infohash: string): Promise<RentalTorrent[]>;
  };
  torlink(host: RentalHost): UploadTorlink | null;
  isUp(host: RentalHost): Promise<boolean>;
  now(): Date;
  env: EnvReader;
  /** List a torrent our seedbox now seeds in the index, marked "seeded by BitTorrented". */
  indexSeeded?(input: { torrentBase64: string; accountId: string | null }): Promise<unknown>;
}

/** Why bytes cannot be sent right now. `code` is for the page's logic, `text` for the person. */
export interface Blocked {
  code: 'unpaid' | 'ended' | 'voided' | 'not-taken' | 'no-torrent' | 'no-host' | 'host-quiet';
  text: string;
}

export interface UploadView {
  offerId: string;
  infohash: string;
  /** The magnet for this torrent, with the request's trackers. */
  magnet: string;
  name: string | null;
  totalBytes: number;
  blocked: Blocked | null;
  /** Where it stands on the host, or null when no host could be asked. */
  state: UploadListing['state'] | null;
  /** 0 to 100 while the host checks the files. */
  progress: number;
  files: UploadFile[];
  /** Where the seedbox is ("Vienna, AT"), once one is chosen. */
  where: string | null;
  chunkBytes: number;
}

interface Access {
  offer: Offer;
  attestation: Attestation;
  infohash: string;
  row: UploadRow | null;
  blocked: Blocked | null;
}

const NO_SUCH = (): HubError => new HubError('no such offer', 404);

/** Words for a host's refusal, when it is one a person can act on. */
function hostRefusal(answer: { status: number; error: string }): string {
  if (answer.status === 0) return 'The seedbox did not answer. Try again in a minute.';
  if (answer.status === 507) return 'The seedbox does not have room for this right now.';
  if (answer.status === 404) return 'The seedbox cannot take uploads yet.';
  return `The seedbox refused that: ${answer.error}.`;
}

export function createUploadService(deps: UploadDeps) {
  const { hub, repo, house, pool } = deps;

  /** The offer as its owner sees it, or a 404 for everybody else. */
  async function access(accountId: string, offerId: string): Promise<Access> {
    const offer = await hub.getOffer(offerId);
    const key = offer ? await deps.publicKeyOf(accountId) : null;
    // Someone else's offer answers exactly like a missing one.
    if (!offer || !key || offer.requesterKey !== key) throw NO_SUCH();
    const attestation = await hub.getAttestation(offer.attestationId);
    const infohash = attestation?.subject.infohashV1 ?? null;
    if (!attestation || !infohash) throw NO_SUCH();
    const row = await repo.get(offer.id);

    let blocked: Blocked | null = null;
    const verdict = housePolicy(
      { visibility: attestation.visibility, basis: attestation.basis, subject: attestation.subject, sizeBytes: offer.sizeBytes },
      deps.env
    );
    if (offer.status === 'voided' || attestation.status === 'voided') {
      blocked = { code: 'voided', text: 'This request was voided, so nothing can be uploaded for it.' };
    } else if (offer.status === 'settled' || Date.parse(offer.expiresAt) <= deps.now().getTime()) {
      blocked = { code: 'ended', text: 'This request has ended.' };
    } else if (offer.status === 'unpaid') {
      blocked = { code: 'unpaid', text: 'Pay for this request first. The files upload as soon as the payment settles.' };
    } else if (!verdict.ok) {
      blocked = { code: 'not-taken', text: 'Our seedboxes do not take this request, so there is nowhere to upload it to.' };
    } else if (!row) {
      blocked = { code: 'no-torrent', text: 'We do not have the .torrent for this request. Add it here, then upload the files.' };
    }
    return { offer, attestation, infohash, row, blocked };
  }

  /** A host is usable when it is configured and its torlink answers. */
  async function usable(host: RentalHost): Promise<UploadTorlink | null> {
    const client = deps.torlink(host);
    return client && (await deps.isUp(host)) ? client : null;
  }

  /**
   * The host this upload belongs on, with the upload registered there. A host
   * already decided (by a lease, or by an earlier request for this offer) is
   * used whatever state it is in; only a first choice shops around.
   */
  async function hostFor(
    found: Access & { row: UploadRow }
  ): Promise<{ host: RentalHost; client: UploadTorlink; listing: UploadListing } | { blocked: Blocked }> {
    const hosts = await pool.listHosts();
    const byId = (id: string | null | undefined): RentalHost | undefined => hosts.find((host) => host.id === id);

    /** Ask a host where the upload stands, registering it when the host has not heard of it. */
    const open = async (client: UploadTorlink): Promise<UploadAnswer<UploadListing>> => {
      const status = await client.uploadStatus(found.infohash);
      return status.ok || status.status !== 404 ? status : client.uploadOpen(found.row.torrentBase64);
    };

    const leased = (await house.listByOffer(found.offer.id)).find((lease) => lease.status === 'held');
    const decided = byId(leased?.hostId) ?? byId(found.row.hostId);
    if (decided) {
      const client = deps.torlink(decided);
      if (!client) return { blocked: { code: 'no-host', text: 'The seedbox holding this request is not available right now.' } };
      const listing = await open(client);
      if (!listing.ok) return { blocked: { code: 'host-quiet', text: hostRefusal(listing) } };
      // A lease placed on another host than an earlier upload wins: that is where it is paid to be.
      if (found.row.hostId !== decided.id) await repo.setHost(found.offer.id, decided.id);
      return { host: decided, client, listing: listing.value };
    }

    // A first choice. Hosts that already hold this torrent come first, then the
    // house's round robin from where it stands, and the first that takes it wins.
    const order = [...hosts].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const last = await house.lastPlacedHostId();
    const after = last === null ? -1 : order.findIndex((host) => host.id > last);
    const inTurn = after <= 0 ? order : [...order.slice(after), ...order.slice(0, after)];
    const holding = [
      await repo.hostForInfohash(found.infohash),
      ...(await house.listHeldByInfohash(found.infohash)).map((lease) => lease.hostId),
      ...(await pool.listLiveTorrentsByInfohash(found.infohash)).filter((rented) => rented.status !== 'conflict').map((rented) => rented.hostId),
    ];
    const candidates = [...new Set([...holding.map(byId).filter((host): host is RentalHost => Boolean(host)), ...inTurn])];

    let refusal: string | null = null;
    for (const host of candidates) {
      const client = await usable(host);
      if (!client) continue;
      const listing = await open(client);
      if (!listing.ok) {
        refusal ??= hostRefusal(listing);
        continue;
      }
      await repo.setHost(found.offer.id, host.id);
      return { host, client, listing: listing.value };
    }
    return {
      blocked: { code: 'no-host', text: refusal ?? 'None of our seedboxes is answering right now. Try again in a few minutes.' },
    };
  }

  function summary(found: Access): { magnet: string; name: string | null } {
    const read = found.row ? readTorrent(Buffer.from(found.row.torrentBase64, 'base64')) : null;
    return {
      magnet: magnetFor({ infoHash: found.infohash, name: read?.name ?? '', trackers: found.offer.trackers }),
      name: read?.name ?? null,
    };
  }

  /** Where an upload stands, for the request's owner. */
  async function view(accountId: string, offerId: string): Promise<UploadView> {
    const found = await access(accountId, offerId);
    const base: UploadView = {
      offerId: found.offer.id,
      infohash: found.infohash,
      ...summary(found),
      totalBytes: found.offer.sizeBytes,
      blocked: found.blocked,
      state: null,
      progress: 0,
      files: [],
      where: null,
      chunkBytes: CHUNK_BYTES,
    };
    if (found.blocked || !found.row) return base;
    const placed = await hostFor({ ...found, row: found.row });
    if ('blocked' in placed) return { ...base, blocked: placed.blocked };
    return {
      ...base,
      name: placed.listing.name || base.name,
      totalBytes: placed.listing.totalBytes,
      state: placed.listing.state,
      progress: placed.listing.progress,
      files: placed.listing.files,
      where: placed.host.region || null,
    };
  }

  /**
   * Keep the .torrent for a request that was posted without one (a magnet, or
   * before uploads existed). It must be the torrent the request names, and must
   * not describe more than was paid for.
   */
  async function registerTorrent(accountId: string, offerId: string, torrentBase64: unknown): Promise<UploadView> {
    const found = await access(accountId, offerId);
    if (found.blocked && found.blocked.code !== 'no-torrent') throw new HubError(found.blocked.text, 409);
    if (typeof torrentBase64 !== 'string' || !torrentBase64.trim()) throw new HubError('Choose the .torrent file for this request');
    if (torrentBase64.length > Math.ceil(MAX_UPLOAD_TORRENT_BYTES / 3) * 4 + 16) {
      throw new HubError('That .torrent is too large for our seedboxes to be handed');
    }
    const bytes = Buffer.from(torrentBase64, 'base64');
    const torrent = readTorrent(bytes);
    const size = torrent ? torrentSizeBytes(bytes) : null;
    if (!torrent || size === null) throw new HubError('That file could not be read as a .torrent');
    if (torrent.infoHash !== found.infohash) throw new HubError('That .torrent is a different torrent from the one this request names');
    if (BigInt(size) * 100n > BigInt(found.offer.sizeBytes) * BigInt(100 + OVERSIZE_PERCENT)) {
      throw new HubError('That .torrent is larger than what this request paid for');
    }
    await repo.save({ offerId: found.offer.id, infohash: found.infohash, accountId, torrentBase64: bytes.toString('base64') });
    return view(accountId, offerId);
  }

  async function ready(accountId: string, offerId: string) {
    const found = await access(accountId, offerId);
    if (found.blocked || !found.row) throw new HubError(found.blocked?.text ?? 'Nothing can be uploaded for this request', 409);
    const placed = await hostFor({ ...found, row: found.row });
    if ('blocked' in placed) throw new HubError(placed.blocked.text, 503);
    return { found, ...placed };
  }

  /**
   * One chunk of one file. The answer always says how much of the file the host
   * holds, so a browser that lost its place (a retry, a second tab) reads where
   * to carry on from instead of guessing.
   */
  async function putChunk(
    accountId: string,
    offerId: string,
    index: number,
    offset: number,
    bytes: ArrayBuffer
  ): Promise<{ ok: true; have: number } | { ok: false; status: number; error: string; have?: number }> {
    if (!Number.isInteger(index) || index < 0) throw new HubError('No such file in this torrent', 404);
    if (!Number.isSafeInteger(offset) || offset < 0) throw new HubError('A chunk starts at a whole number of bytes');
    if (bytes.byteLength === 0) throw new HubError('That chunk is empty');
    if (bytes.byteLength > MAX_CHUNK_BYTES) throw new HubError('That chunk is too large', 413);
    const { found, client, listing } = await ready(accountId, offerId);
    if (listing.state !== 'open') {
      throw new HubError('The seedbox already has this torrent and is checking or seeding it, so it takes no more bytes.', 409);
    }
    const sent = await client.uploadPut(found.infohash, index, offset, bytes);
    if (sent.ok) return { ok: true, have: sent.value.have };
    // The host's own refusals (a hole, an overrun, busy) are for the browser to act on.
    if (sent.status === 409 || sent.status === 413 || sent.status === 404) {
      return { ok: false, status: sent.status, error: sent.error, ...(sent.have !== undefined ? { have: sent.have } : {}) };
    }
    throw new HubError(hostRefusal(sent), sent.status === 507 ? 507 : 502);
  }

  /**
   * Every file is there: have the host add the torrent over them. It carries a
   * seed limit from the start, because our daemons stop a torrent two hours
   * after it finishes unless it has one of its own (rental/torlink.ts): the
   * lease's limit when a lease is already placed, otherwise the rest of the
   * offer's term, which the house brings up to the lease on its next pass.
   */
  async function finish(accountId: string, offerId: string): Promise<UploadView> {
    const { found, host, client, listing } = await ready(accountId, offerId);
    if (listing.state === 'open') {
      const short = listing.files.filter((file) => file.have < file.length);
      if (short.length > 0) {
        throw new HubError(`${short.length} ${short.length === 1 ? 'file is' : 'files are'} not fully uploaded yet`, 409);
      }
      const leased = (await house.listByOffer(found.offer.id)).find((lease) => lease.status === 'held' && lease.hostId === host.id);
      const untilEnd = Math.ceil((Date.parse(found.offer.expiresAt) - deps.now().getTime()) / 1000) + SEED_MARGIN_HOURS * 3600;
      const added = await client.uploadFinish(found.infohash, { seedTimeSeconds: leased?.seedTimeSeconds ?? Math.max(3600, untilEnd) });
      if (!added.ok) throw new HubError(hostRefusal(added), added.status === 409 ? 409 : 502);
      await repo.markFinished(found.offer.id, deps.now());
      // A paid, public, signed request our own box now seeds: it goes in the
      // index as seeded here. The upload stands whether or not the index takes it.
      if (deps.indexSeeded && found.row) {
        await deps.indexSeeded({ torrentBase64: found.row.torrentBase64, accountId }).catch((error: unknown) => {
          console.error('[openswarm] could not index an uploaded torrent', error instanceof Error ? error.message : error);
        });
      }
    }
    return view(accountId, offerId);
  }

  return { view, registerTorrent, putChunk, finish };
}

export type UploadService = ReturnType<typeof createUploadService>;

let service: UploadService | null = null;

/** The upload service wired to the real hub, pool and hosts. */
export function uploads(): UploadService {
  if (!service) {
    const fetchImpl: typeof fetch = (...args) => fetch(...args);
    const isUp = createHealthProbe(fetchImpl);
    service = createUploadService({
      hub: { getOffer, getAttestation },
      publicKeyOf: requesterPublicKey,
      repo: supabaseUploadRepo,
      house: supabaseHouseRepo,
      pool: supabaseRentalRepo,
      torlink: (host) => {
        const conn = connectHost(host, processEnv);
        return conn ? new TorlinkClient(conn, fetchImpl) : null;
      },
      isUp: async (host) => {
        const conn = connectHost(host, processEnv);
        return conn ? isUp(conn.http.baseUrl) : false;
      },
      now: () => new Date(),
      env: processEnv,
      indexSeeded: indexSeededTorrent,
    });
  }
  return service;
}
