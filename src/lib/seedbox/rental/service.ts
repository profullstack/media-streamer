/**
 * BitTorrented seedbox: rent capacity on our own box, prepaid per GB.
 *
 * Flow: accept the rental terms -> buy a GB pack through CoinPay (metadata.type
 * "seedbox_gb", settled by the one CoinPay webhook) -> add magnets, which this server
 * hands to the shared host's torlink -> each finished torrent is measured on the host
 * and its full size charged once -> finished files are downloaded through our proxy.
 *
 * Isolation: torlink has one download directory and no per-torrent path option, so a
 * renter's view is whatever seedbox_rental_torrents ties to them by infohash. Files are
 * served only under the name torlink reports for an infohash the renter owns, and a
 * name claimed by two different infohashes belongs to the one added first: the later
 * one is marked "conflict", dropped from torlink and never served. This is capacity
 * rental, not content: nothing here lists, suggests or prices a title.
 */

import { getCoinPayPortalClient } from '@/lib/coinpayportal/client';
import type { CryptoBlockchain } from '@/lib/coinpayportal/types';
import { toMagnet } from '@/lib/seedbox/magnet-input';
import { safePathSegments } from '@/lib/seedbox/files';
import { parseMagnet } from '@/lib/seedbox/shares/magnet';
import { connectHost, processEnv, toPublicHost, type EnvReader, type PublicRentalHost, type RentalHost } from './hosts';
import { createHealthProbe, type HealthProbe } from './health';
import { GB_PACKS, canAddTorrent, isGbPack, packPriceUsd, remainingGb } from './pricing';
import { supabaseRentalRepo, type RentalRepo, type RentalTorrent } from './repository';
import { RENTAL_TERMS_VERSION } from './terms';
import { isCoinPayPaymentUrl } from './checkout-url';
import { TorlinkClient, torlinkMagnet, type FileEntry, type TorlinkTorrent } from './torlink';
import { houseHolds } from '@/lib/openswarm/house/repository';

export const GB_PAYMENT_TYPE = 'seedbox_gb';

export class RentalError extends Error {
  constructor(
    message: string,
    public status = 400
  ) {
    super(message);
    this.name = 'RentalError';
  }
}

type CreatePayment = (params: {
  amount: number;
  blockchain: CryptoBlockchain;
  description?: string;
  metadata?: Record<string, string>;
  webhookUrl?: string;
  redirectUrl?: string;
}) => Promise<{ payment: { id: string }; paymentUrl: string }>;

export interface RentalDeps {
  repo: RentalRepo;
  env: EnvReader;
  fetchImpl: typeof fetch;
  createPayment: CreatePayment;
  /** Liveness of a host's add-API (./health.ts). Defaults to a cached /health probe. */
  isUp?: HealthProbe;
  /** 0 <= n < 1, for choosing among equal hosts. Defaults to Math.random. */
  random?: () => number;
  /**
   * Does something other than a renter still need this torrent on this host? The house
   * seeder (src/lib/openswarm/house) keeps leased torrents on the same hosts and reuses
   * a renter's copy when there is one, so a renter removing their row, or running out
   * of GB, must not delete or pause what a paid lease is still seeding.
   */
  heldElsewhere?: (hostId: string, infohash: string) => Promise<boolean>;
}

export interface RentalOverview {
  hosts: PublicRentalHost[];
  balance: { gbPurchased: number; gbUsed: number; remainingGb: number };
  termsVersion: string;
  termsAccepted: boolean;
  packs: { gb: number; priceUsd: number }[];
  priceUsdPerGb: number | null;
}

export interface RenterTorrent {
  id: string;
  infohash: string;
  name: string | null;
  status: RentalTorrent['status'];
  progress: number;
  peers: number;
  speed: number;
  sizeBytes: number | null;
  charged: boolean;
  ready: boolean;
}

const LOW_FEE: CryptoBlockchain[] = ['SOL', 'USDC_SOL', 'POL', 'USDC_POL'];

/** Our public URL, from config only (never from the request), for CoinPay's return link. */
function appBaseUrl(): string {
  return (process.env.NEXT_PUBLIC_APP_URL || 'https://bittorrented.com').replace(/\/+$/, '');
}

export function createRentalService(deps: RentalDeps) {
  const { repo, env } = deps;

  const isUp: HealthProbe = deps.isUp ?? createHealthProbe(deps.fetchImpl);

  /** Configured AND answering. A host that is down is not capacity. */
  async function hostUp(host: RentalHost): Promise<boolean> {
    const conn = connectHost(host, env);
    return conn ? isUp(conn.http.baseUrl) : false;
  }

  /** Hosts that are configured and answering, in listing order. */
  async function liveHosts(hosts: RentalHost[]): Promise<RentalHost[]> {
    const up = await Promise.all(hosts.map((h) => hostUp(h)));
    return hosts.filter((_, i) => up[i]);
  }

  const random = deps.random ?? Math.random;

  /** Fails toward keeping: if the lease table cannot be read, nothing is deleted or paused on its account. */
  async function heldElsewhere(hostId: string, infohash: string): Promise<boolean> {
    if (!deps.heldElsewhere) return false;
    try {
      return await deps.heldElsewhere(hostId, infohash);
    } catch {
      return true;
    }
  }

  /** Any one of them: every host is the same product at the same price. */
  function anyOf<T>(items: T[]): T | null {
    if (items.length === 0) return null;
    return items[Math.min(items.length - 1, Math.floor(random() * items.length))] ?? null;
  }

  async function pickHost(hostId?: string | null): Promise<RentalHost | null> {
    const usable = await liveHosts(await repo.listHosts());
    if (hostId) return usable.find((h) => h.id === hostId) ?? null;
    return anyOf(usable);
  }

  /**
   * Where a renter's torrent goes. Their row names one host, the one they are
   * metered on; src/lib/seedbox/copies has the other boxes seed it once it finished:
   *  - the renter already has it somewhere: that host, so their list never holds
   *    the same torrent twice;
   *  - another renter has it: that host, so both list entries are the one copy
   *    torlink already holds for the infohash (nothing is downloaded again);
   *  - nobody has it: any live host, chosen at random so the load spreads.
   */
  async function hostForTorrent(userId: string, infohash: string): Promise<RentalHost | null> {
    const usable = await liveHosts(await repo.listHosts());
    const held = (await repo.listLiveTorrentsByInfohash(infohash)).filter((t) => t.status !== 'conflict');
    const byId = (id: string): RentalHost | undefined => usable.find((h) => h.id === id);
    const mine = held.find((t) => t.userId === userId && byId(t.hostId));
    if (mine) return byId(mine.hostId) ?? null;
    const theirs = held.find((t) => byId(t.hostId));
    if (theirs) return byId(theirs.hostId) ?? null;
    return anyOf(usable);
  }

  async function toPublic(hosts: RentalHost[]): Promise<PublicRentalHost[]> {
    const up = await Promise.all(hosts.map((h) => hostUp(h)));
    return hosts.map((h, i) => ({ ...toPublicHost(h, env), available: up[i] === true }));
  }

  function client(host: RentalHost): TorlinkClient | null {
    const conn = connectHost(host, env);
    return conn ? new TorlinkClient(conn, deps.fetchImpl) : null;
  }

  async function requireTerms(userId: string): Promise<void> {
    if (!(await repo.getTermsAcceptedAt(userId, RENTAL_TERMS_VERSION))) {
      throw new RentalError('Accept the seedbox rental terms first', 403);
    }
  }

  async function overview(userId: string): Promise<RentalOverview> {
    const [hosts, balance, accepted] = await Promise.all([
      repo.listHosts(),
      repo.getBalance(userId),
      repo.getTermsAcceptedAt(userId, RENTAL_TERMS_VERSION),
    ]);
    const publicHosts = await toPublic(hosts);
    const first = (await liveHosts(hosts))[0] ?? hosts.find((h) => connectHost(h, env)) ?? hosts[0] ?? null;
    const rate = first?.priceUsdPerGb ?? null;
    return {
      hosts: publicHosts,
      balance: { ...balance, remainingGb: remainingGb(balance) },
      termsVersion: RENTAL_TERMS_VERSION,
      termsAccepted: accepted !== null,
      packs: rate === null ? [] : GB_PACKS.map((gb) => ({ gb, priceUsd: packPriceUsd(gb, rate) })),
      priceUsdPerGb: rate,
    };
  }

  async function acceptTerms(userId: string, version: unknown): Promise<void> {
    if (version !== RENTAL_TERMS_VERSION) {
      throw new RentalError('The rental terms have changed. Reload the page and read them again.', 409);
    }
    await repo.acceptTerms(userId, RENTAL_TERMS_VERSION);
  }

  async function checkout(
    userId: string,
    input: { gb: unknown; hostId?: string | null; blockchain?: unknown }
  ): Promise<{ paymentUrl: string; orderId: string; amountUsd: number }> {
    await requireTerms(userId);
    if (!isGbPack(input.gb)) throw new RentalError(`Choose a pack of ${GB_PACKS.join(', ')} GB`, 400);
    const host = await pickHost(input.hostId);
    if (!host) throw new RentalError('No seedbox capacity is open right now', 503);
    const amountUsd = packPriceUsd(input.gb, host.priceUsdPerGb);
    const order = await repo.createOrder({
      userId,
      hostId: host.id,
      gb: input.gb,
      priceUsdPerGb: host.priceUsdPerGb,
      amountUsd,
      termsVersion: RENTAL_TERMS_VERSION,
    });
    const blockchain =
      typeof input.blockchain === 'string' && (LOW_FEE as string[]).includes(input.blockchain)
        ? (input.blockchain as CryptoBlockchain)
        : 'SOL';
    const base = appBaseUrl();
    const payment = await deps.createPayment({
      amount: amountUsd,
      blockchain,
      description: `BitTorrented seedbox: ${input.gb} GB`,
      metadata: { type: GB_PAYMENT_TYPE, orderId: order.id },
      webhookUrl: `${base}/api/webhooks/coinpayportal`,
      redirectUrl: `${base}/seedboxes?tab=hosted&order=${order.id}`,
    });
    await repo.setOrderPaymentId(order.id, payment.payment.id);
    if (!isCoinPayPaymentUrl(payment.paymentUrl)) throw new RentalError('Checkout is not available right now', 502);
    return { paymentUrl: payment.paymentUrl, orderId: order.id, amountUsd };
  }

  /** From the one CoinPay webhook (metadata.type = seedbox_gb). Replays credit nothing. */
  async function handleWebhook(payload: { type: string; paymentId: string }): Promise<{
    handled: boolean;
    action: string;
  }> {
    switch (payload.type) {
      case 'payment.confirmed':
      case 'payment.forwarded': {
        const outcome = await repo.creditOrder(payload.paymentId, payload.type);
        if (outcome === 'not_found') return { handled: false, action: 'order_not_found' };
        return { handled: true, action: outcome };
      }
      case 'payment.failed':
      case 'payment.expired':
        await repo.expireOrder(payload.paymentId);
        return { handled: true, action: 'expired' };
      default:
        return { handled: true, action: `ignored:${payload.type}` };
    }
  }

  async function addTorrent(userId: string, magnetInput: unknown): Promise<RentalTorrent> {
    await requireTerms(userId);
    if (!canAddTorrent(await repo.getBalance(userId))) {
      throw new RentalError('Your GB balance is used up. Buy more GB to add torrents.', 402);
    }
    // A magnet link, or just the infohash (src/lib/seedbox/magnet-input.ts builds the magnet).
    const magnet = toMagnet(magnetInput);
    if (!magnet) throw new RentalError('Paste a magnet link or an infohash', 400);
    const parsed = parseMagnet(magnet);
    if (!parsed) throw new RentalError('Could not read the infohash from that magnet link', 400);
    const host = await hostForTorrent(userId, parsed.infohash);
    const torlink = host ? client(host) : null;
    if (!host || !torlink) throw new RentalError('No seedbox capacity is open right now', 503);
    const sent = await torlink.add(torlinkMagnet(magnet, parsed.infohash));
    if (!sent.ok) throw new RentalError(sent.message, 502);
    const label = parsed.name ? parsed.name.slice(0, 200) : null;
    return repo.upsertTorrent({ userId, hostId: host.id, infohash: parsed.infohash, label });
  }

  // -------------------------------------------------------------------------
  // Metering: learn names, settle conflicts, charge finished torrents once,
  // pause renters who ran out and resume them when they top up.
  // -------------------------------------------------------------------------

  async function meterHost(host: RentalHost): Promise<Map<string, TorlinkTorrent> | null> {
    const torlink = client(host);
    if (!torlink) return null;
    const live = await torlink.status();
    if (!live) return null;
    const rows = await repo.listLiveTorrents(host.id);

    // 1. Names from torlink, and who owns each name (first added wins).
    const owner = new Map<string, string>();
    for (const row of rows) {
      const name = live.get(row.infohash)?.name ?? row.name;
      if (name && name !== row.name) {
        await repo.updateTorrent(row.id, { name });
        row.name = name;
      }
      if (row.name && row.status !== 'conflict') {
        const key = row.name.toLowerCase();
        if (!owner.has(key)) owner.set(key, row.infohash);
      }
    }
    for (const row of rows) {
      if (!row.name || row.status === 'conflict') continue;
      if (owner.get(row.name.toLowerCase()) !== row.infohash) {
        await repo.updateTorrent(row.id, { status: 'conflict' });
        row.status = 'conflict';
        // remove, never delete: the files on disk under that name are someone else's.
        await torlink.control(row.infohash, 'remove');
      }
    }

    // 2. Charge what finished.
    const remaining = new Map<string, number>();
    const balanceOf = async (userId: string): Promise<number> => {
      if (!remaining.has(userId)) remaining.set(userId, remainingGb(await repo.getBalance(userId)));
      return remaining.get(userId) as number;
    };
    for (const row of rows) {
      if (row.status === 'conflict' || !live.get(row.infohash)?.complete || !row.name) continue;
      if (!row.chargedAt) {
        const tree = await torlink.tree(row.name);
        if (!tree) continue; // file server not answering: try again next run
        const out = await repo.chargeTorrent(row.id, tree.totalBytes);
        remaining.set(row.userId, out.remainingGb);
        row.chargedAt = 'now';
      }
      if (row.status !== 'complete') {
        await repo.updateTorrent(row.id, { status: 'complete' });
        row.status = 'complete';
      }
    }

    // 3. Out of GB: pause unfinished downloads (unless someone with GB shares the infohash).
    const funded = new Set<string>();
    for (const row of rows) {
      if (row.status !== 'conflict' && (await balanceOf(row.userId)) > 0) funded.add(row.infohash);
    }
    for (const row of rows) {
      if (row.status !== 'active' && row.status !== 'paused') continue;
      const entry = live.get(row.infohash);
      if (!entry || entry.complete) continue;
      const hasGb = (await balanceOf(row.userId)) > 0;
      if (!hasGb && row.status === 'active') {
        if (!funded.has(row.infohash) && !(await heldElsewhere(host.id, row.infohash))) {
          await torlink.control(row.infohash, 'pause');
        }
        await repo.updateTorrent(row.id, { status: 'paused' });
        row.status = 'paused';
      } else if (hasGb && row.status === 'paused') {
        await torlink.control(row.infohash, 'resume');
        await repo.updateTorrent(row.id, { status: 'active' });
        row.status = 'active';
      }
    }
    return live;
  }

  let running: Promise<void> | null = null;
  /** Meter every host; concurrent calls share one run. */
  async function meterAll(): Promise<void> {
    if (running) return running;
    running = (async () => {
      for (const host of await repo.listHosts()) {
        try {
          await meterHost(host);
        } catch (error) {
          console.error('[seedbox-rental] metering failed', host.slug, error instanceof Error ? error.message : error);
        }
      }
    })().finally(() => {
      running = null;
    });
    return running;
  }

  async function listTorrents(userId: string): Promise<RenterTorrent[]> {
    const hosts = await repo.listHosts();
    const live = new Map<string, Map<string, TorlinkTorrent> | null>();
    for (const host of hosts) live.set(host.id, await meterHost(host).catch(() => null));
    const rows = await repo.listTorrentsForUser(userId);
    return rows.map((row) => {
      const entry = live.get(row.hostId)?.get(row.infohash);
      const ready = row.status === 'complete' && Boolean(row.name);
      return {
        id: row.id,
        infohash: row.infohash,
        name: row.name ?? row.label,
        status: row.status,
        progress: ready ? 100 : (entry?.progress ?? 0),
        peers: entry?.peers ?? 0,
        speed: entry?.speed ?? 0,
        sizeBytes: row.sizeBytes,
        charged: row.chargedAt !== null,
        ready,
      };
    });
  }

  async function ownTorrent(userId: string, torrentId: string): Promise<RentalTorrent> {
    const row = await repo.getTorrent(torrentId);
    // Someone else's torrent answers exactly like a missing one.
    if (!row || row.userId !== userId || row.status === 'removed') throw new RentalError('Torrent not found', 404);
    return row;
  }

  async function removeTorrent(userId: string, torrentId: string): Promise<void> {
    const row = await ownTorrent(userId, torrentId);
    await repo.updateTorrent(row.id, { status: 'removed' });
    if (row.status === 'conflict') return; // already dropped from torlink; the files are not its own
    const host = (await repo.listHosts()).find((h) => h.id === row.hostId);
    const torlink = host ? client(host) : null;
    if (!torlink) return;
    const others = (await repo.listLiveTorrents(row.hostId)).filter((t) => t.infohash === row.infohash && t.id !== row.id);
    if (others.length === 0 && !(await heldElsewhere(row.hostId, row.infohash))) await torlink.control(row.infohash, 'delete');
  }

  async function readyTorrent(userId: string, torrentId: string): Promise<{ row: RentalTorrent; torlink: TorlinkClient }> {
    const row = await ownTorrent(userId, torrentId);
    if (row.status !== 'complete' || !row.name) throw new RentalError('This torrent has not finished yet', 409);
    const host = (await repo.listHosts()).find((h) => h.id === row.hostId);
    const torlink = host ? client(host) : null;
    if (!torlink) throw new RentalError('The seedbox is not reachable right now', 503);
    return { row, torlink };
  }

  async function listFiles(userId: string, torrentId: string): Promise<FileEntry[]> {
    const { row, torlink } = await readyTorrent(userId, torrentId);
    const tree = await torlink.tree(row.name as string);
    if (!tree) throw new RentalError('The files are not available right now', 502);
    return tree.files;
  }

  /** Proxy one finished file (Range passes through). `relPath` is inside the torrent. */
  async function downloadFile(
    userId: string,
    torrentId: string,
    relPath: string | null,
    opts: { method: 'GET' | 'HEAD'; range?: string | null; signal?: AbortSignal }
  ): Promise<Response> {
    const { row, torlink } = await readyTorrent(userId, torrentId);
    const name = row.name as string;
    let full = name;
    if (relPath && relPath.trim()) {
      const segments = safePathSegments(relPath);
      if (!segments) throw new RentalError('Invalid file path', 400);
      full = `${name}/${segments.join('/')}`;
    }
    const upstream = await torlink.fetchFile(full, opts).catch(() => null);
    if (!upstream) throw new RentalError('The seedbox is not reachable right now', 502);
    if (!upstream.ok && upstream.status !== 206) {
      return Response.json({ error: upstream.status === 416 ? 'Range not satisfiable' : 'File not found' }, {
        status: upstream.status === 416 ? 416 : 404,
      });
    }
    // A directory answers JSON without Accept-Ranges; only files are downloadable.
    if ((upstream.headers.get('accept-ranges') ?? '').toLowerCase() !== 'bytes') {
      await upstream.body?.cancel().catch(() => {});
      throw new RentalError('That path is a folder, not a file', 400);
    }
    const headers = new Headers();
    for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'last-modified']) {
      const v = upstream.headers.get(h);
      if (v) headers.set(h, v);
    }
    const filename = full.split('/').pop() || 'download';
    headers.set('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`);
    headers.set('cache-control', 'private, no-store');
    headers.set('x-content-type-options', 'nosniff');
    return new Response(opts.method === 'HEAD' ? null : upstream.body, { status: upstream.status, headers });
  }

  async function publicHosts(): Promise<PublicRentalHost[]> {
    return toPublic(await repo.listHosts());
  }

  return {
    overview,
    acceptTerms,
    checkout,
    handleWebhook,
    addTorrent,
    meterHost,
    meterAll,
    listTorrents,
    removeTorrent,
    listFiles,
    downloadFile,
    publicHosts,
  };
}

export type RentalService = ReturnType<typeof createRentalService>;

let service: RentalService | null = null;
export function getRentalService(): RentalService {
  if (!service) {
    service = createRentalService({
      repo: supabaseRentalRepo,
      env: processEnv,
      fetchImpl: (...args) => fetch(...args),
      createPayment: (params) => getCoinPayPortalClient().createPayment(params),
      heldElsewhere: (hostId, infohash) => houseHolds(hostId, infohash),
    });
  }
  return service;
}

/** JSON error for a route from a thrown RentalError (anything else is a 500). */
export function rentalErrorResponse(error: unknown): Response {
  if (error instanceof RentalError) return Response.json({ error: error.message }, { status: error.status });
  console.error('[seedbox-rental]', error instanceof Error ? error.message : error);
  return Response.json({ error: 'Something went wrong' }, { status: 500 });
}
