import { describe, expect, it, beforeEach, vi } from 'vitest';

vi.mock('@/lib/supabase', () => ({ createServerClient: () => ({}) }));
vi.mock('@/lib/coinpayportal/client', () => ({ getCoinPayPortalClient: () => ({}) }));

import { connectHost, isAllowedEnvName, toPublicHost, type RentalHost } from './hosts';
import { MemoryRentalRepo } from './memory-repo';
import {
  BYTES_PER_GB,
  DEFAULT_PRICE_USD_PER_GB,
  GB_PACKS,
  formatRate,
  bytesToGb,
  canAddTorrent,
  normalizeRate,
  packPriceUsd,
  remainingGb,
} from './pricing';
import { RentalError, createRentalService, type RentalService } from './service';
import { RENTAL_TERMS_VERSION } from './terms';
import { isCoinPayPaymentUrl } from './checkout-url';

const HASH_A = 'a'.repeat(40);
const HASH_B = 'b'.repeat(40);
const HASH_C = 'c'.repeat(40);
const magnet = (hash: string, dn = 'x') => `magnet:?xt=urn:btih:${hash}&dn=${dn}`;

const ENV: Record<string, string> = {
  SEEDBOX_RENTAL_ADD_API_URL: 'http://host.test:9161',
  SEEDBOX_RENTAL_FILES_URL: 'http://host.test:9160',
  SEEDBOX_RENTAL_API_TOKEN: 'add-token',
  SEEDBOX_RENTAL_FILES_TOKEN: 'files-token',
};

function host(overrides: Partial<RentalHost> = {}): RentalHost {
  return {
    id: 'host-1',
    slug: 'vienna-1',
    label: 'BitTorrented seedbox',
    region: 'Vienna, AT',
    priceUsdPerGb: 0.008,
    capacityGb: 3100,
    freeGb: 3100,
    addApiUrlEnv: 'SEEDBOX_RENTAL_ADD_API_URL',
    filesUrlEnv: 'SEEDBOX_RENTAL_FILES_URL',
    addTokenEnv: 'SEEDBOX_RENTAL_API_TOKEN',
    filesTokenEnv: 'SEEDBOX_RENTAL_FILES_TOKEN',
    active: true,
    ...overrides,
  };
}

/** A fake torlink: /add, /control, /downloads, and a file server over `disk`. */
class FakeTorlink {
  downloads = new Map<string, { name: string; progress: number; status: string }>();
  seeds = new Map<string, { name: string }>();
  /** Top-level entries: a file (size) or a directory of files. */
  disk = new Map<string, number | Record<string, number>>();
  controls: { id: string; action: string }[] = [];
  seenAuth = new Set<string>();

  finish(hash: string, name: string, entry: number | Record<string, number>): void {
    this.downloads.delete(hash);
    this.seeds.set(hash, { name });
    this.disk.set(name, entry);
  }

  fetch = async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input));
    const auth = new Headers(init.headers).get('authorization') ?? '';
    this.seenAuth.add(auth);
    const method = init.method ?? 'GET';
    if (url.port === '9161') {
      if (auth !== 'Bearer add-token') return Response.json({ error: 'unauthorized' }, { status: 401 });
      const body = init.body ? JSON.parse(String(init.body)) : {};
      if (url.pathname === '/add') {
        const hash = /btih:([0-9a-f]{40})/i.exec(body.magnet)?.[1]?.toLowerCase();
        if (!hash) return Response.json({ error: 'invalid' }, { status: 400 });
        if (this.downloads.has(hash) || this.seeds.has(hash)) return Response.json({ ok: true, outcome: 'duplicate' });
        const dn = new URLSearchParams(body.magnet.split('?')[1]).get('dn') ?? hash;
        this.downloads.set(hash, { name: dn, progress: 10, status: 'downloading' });
        return Response.json({ ok: true, outcome: 'added' });
      }
      if (url.pathname === '/control') {
        this.controls.push({ id: body.id, action: body.action });
        const d = this.downloads.get(body.id);
        if (d && body.action === 'pause') d.status = 'paused';
        if (d && body.action === 'resume') d.status = 'downloading';
        return Response.json({ ok: true });
      }
      if (url.pathname === '/downloads') {
        return Response.json({
          downloads: [...this.downloads].map(([id, d]) => ({ id, ...d, peers: 3, speed: 100 })),
          seeds: [...this.seeds].map(([id, s]) => ({ id, name: s.name, status: 'seeding', peers: 1 })),
        });
      }
      return Response.json({ error: 'not found' }, { status: 404 });
    }
    if (auth !== 'Bearer files-token') return Response.json({ error: 'unauthorized' }, { status: 401 });
    const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    const top = this.disk.get(parts[0] ?? '');
    if (top === undefined) return Response.json({ error: 'not found' }, { status: 404 });
    if (typeof top === 'number') {
      if (parts.length !== 1) return Response.json({ error: 'not found' }, { status: 404 });
      return this.file(top, method, new Headers(init.headers).get('range'));
    }
    const rel = parts.slice(1).join('/');
    const fsize = top[rel];
    if (fsize === undefined) {
      // A directory: list its direct children (files and subdirectories).
      const prefix = rel ? `${rel}/` : '';
      const children = new Map<string, { name: string; type: string; size?: number }>();
      for (const [path, size] of Object.entries(top)) {
        if (!path.startsWith(prefix)) continue;
        const [head, ...rest] = path.slice(prefix.length).split('/');
        children.set(head, rest.length ? { name: head, type: 'dir' } : { name: head, type: 'file', size });
      }
      if (children.size === 0) return Response.json({ error: 'not found' }, { status: 404 });
      return new Response(method === 'HEAD' ? null : JSON.stringify({ entries: [...children.values()] }), {
        headers: { 'content-type': 'application/json' },
      });
    }
    return this.file(fsize, method, new Headers(init.headers).get('range'));
  };

  private file(size: number, method: string, range: string | null): Response {
    const base = { 'accept-ranges': 'bytes', 'content-type': 'application/octet-stream' };
    if (range) {
      const [, s, e] = /bytes=(\d+)-(\d*)/.exec(range) ?? [];
      const end = e ? Number(e) : size - 1;
      return new Response(method === 'HEAD' ? null : 'x'.repeat(end - Number(s) + 1), {
        status: 206,
        headers: { ...base, 'content-range': `bytes ${s}-${end}/${size}`, 'content-length': String(end - Number(s) + 1) },
      });
    }
    return new Response(method === 'HEAD' ? null : 'x'.repeat(Math.min(size, 16)), {
      headers: { ...base, 'content-length': String(size) },
    });
  }
}

describe('pricing', () => {
  it('prices packs per GB, rounded to the cent', () => {
    expect(DEFAULT_PRICE_USD_PER_GB).toBe(0.008);
    expect(GB_PACKS).toEqual([125, 500, 2000]);
    expect(packPriceUsd(125, 0.008)).toBe(1);
    expect(packPriceUsd(500, 0.008)).toBe(4);
    expect(packPriceUsd(2000, 0.008)).toBe(16);
    expect(formatRate(0.008)).toBe('$0.008');
    expect(formatRate(0.35)).toBe('$0.35');
    expect(packPriceUsd(3, 0.333)).toBe(1);
    expect(() => packPriceUsd(0, 0.35)).toThrow();
  });

  it('falls back to the default rate for a bad one', () => {
    expect(normalizeRate('0.5')).toBe(0.5);
    expect(normalizeRate(-1)).toBe(0.008);
    expect(normalizeRate('abc')).toBe(0.008);
  });

  it('counts decimal GB to the byte', () => {
    expect(bytesToGb(BYTES_PER_GB)).toBe(1);
    expect(bytesToGb(2_500_000_000)).toBe(2.5);
    expect(bytesToGb(1)).toBe(1e-9);
    expect(bytesToGb(-5)).toBe(0);
    expect(remainingGb({ gbPurchased: 10, gbUsed: 2.5 })).toBe(7.5);
    expect(canAddTorrent({ gbPurchased: 10, gbUsed: 10 })).toBe(false);
    expect(canAddTorrent(null)).toBe(false);
  });
});

describe('checkout url', () => {
  it('only accepts CoinPay payment pages', () => {
    expect(isCoinPayPaymentUrl('https://coinpayportal.com/pay/abc')).toBe(true);
    expect(isCoinPayPaymentUrl('https://evil.test/pay/abc')).toBe(false);
    expect(isCoinPayPaymentUrl('https://coinpayportal.com.evil.test/pay/abc')).toBe(false);
    expect(isCoinPayPaymentUrl('javascript:alert(1)')).toBe(false);
    expect(isCoinPayPaymentUrl(null)).toBe(false);
  });
});

describe('hosts', () => {
  const env = (n: string) => ENV[n];

  it('connects only with every env value set, from SEEDBOX_RENTAL_ names', () => {
    expect(connectHost(host(), env)?.http.baseUrl).toBe('http://host.test:9161');
    expect(connectHost(host({ active: false }), env)).toBeNull();
    expect(connectHost(host(), (n) => (n === 'SEEDBOX_RENTAL_FILES_TOKEN' ? undefined : ENV[n]))).toBeNull();
    // A row cannot make the app read (and send) an unrelated secret.
    expect(connectHost(host({ addTokenEnv: 'SUPABASE_SERVICE_ROLE_KEY' }), () => 'secret')).toBeNull();
    expect(isAllowedEnvName('SEEDBOX_RENTAL_API_TOKEN')).toBe(true);
    expect(isAllowedEnvName('CRON_SECRET')).toBe(false);
  });

  it('public view carries no URL or env name', () => {
    const pub = toPublicHost(host(), env);
    expect(pub.available).toBe(true);
    expect(JSON.stringify(pub)).not.toMatch(/SEEDBOX_RENTAL|host\.test|token/);
  });
});

describe('rental service', () => {
  let repo: MemoryRentalRepo;
  let tl: FakeTorlink;
  let svc: RentalService;
  let payments: number;
  /** Add-API base URLs that are not answering /health. */
  let down: Set<string>;
  /** What the service's random source returns next (0 = first host, 0.99 = last). */
  let roll: number;
  /** `host:infohash` pairs a house lease still needs (src/lib/openswarm/house); 'boom' makes the lookup fail. */
  let leased: Set<string>;

  async function fund(userId: string, gb: 125 | 500 | 2000) {
    await svc.acceptTerms(userId, RENTAL_TERMS_VERSION);
    await svc.checkout(userId, { gb });
    await svc.handleWebhook({ type: 'payment.confirmed', paymentId: `pay-${payments}` });
  }

  beforeEach(() => {
    repo = new MemoryRentalRepo();
    repo.hosts = [host()];
    tl = new FakeTorlink();
    payments = 0;
    down = new Set();
    roll = 0;
    leased = new Set();
    svc = createRentalService({
      repo,
      env: (n) => ENV[n],
      fetchImpl: tl.fetch as typeof fetch,
      isUp: async (baseUrl) => !down.has(baseUrl),
      random: () => roll,
      heldElsewhere: async (hostId, infohash) => {
        if (leased.has('boom')) throw new Error('lease table unreachable');
        return leased.has(`${hostId}:${infohash}`);
      },
      createPayment: async () => {
        payments += 1;
        return { payment: { id: `pay-${payments}` }, paymentUrl: `https://coinpayportal.com/pay/pay-${payments}` };
      },
    });
  });

  it('does not list or pick a host that is not answering', async () => {
    // Configured (env set, active) but its daemon is down: not capacity.
    down.add('http://host.test:9161');
    expect((await svc.publicHosts())[0]?.available).toBe(false);
    expect((await svc.overview('u1')).hosts[0]?.available).toBe(false);
    await svc.acceptTerms('u1', RENTAL_TERMS_VERSION);
    await expect(svc.checkout('u1', { gb: 125 })).rejects.toMatchObject({ status: 503 });
    // Back up: open again, with no restart or cache to clear on our side.
    down.clear();
    expect((await svc.publicHosts())[0]?.available).toBe(true);
    await expect(svc.checkout('u1', { gb: 125 })).resolves.toMatchObject({ amountUsd: 1 });
  });

  describe('where a torrent goes', () => {
    beforeEach(() => {
      // Two hosts answering (the fake torlink stands in for both).
      repo.hosts = [host(), host({ id: 'host-2', slug: 'japan-1', region: 'Japan' })];
    });

    it('picks any live host at random, one host per torrent', async () => {
      await fund('u1', 125);
      roll = 0;
      const first = await svc.addTorrent('u1', magnet(HASH_A, 'A'));
      roll = 0.99;
      const second = await svc.addTorrent('u1', magnet(HASH_B, 'B'));
      expect(first.hostId).toBe('host-1');
      expect(second.hostId).toBe('host-2');
      // No redundancy: each torrent is on exactly one host.
      expect((await repo.listLiveTorrentsByInfohash(HASH_A)).map((t) => t.hostId)).toEqual(['host-1']);
      expect((await repo.listLiveTorrentsByInfohash(HASH_B)).map((t) => t.hostId)).toEqual(['host-2']);
    });

    it('never lists the same torrent twice for one renter', async () => {
      await fund('u1', 125);
      roll = 0;
      const first = await svc.addTorrent('u1', magnet(HASH_A, 'A'));
      // The dice now point at the other host; the list entry already exists.
      roll = 0.99;
      const again = await svc.addTorrent('u1', magnet(HASH_A, 'A'));
      expect(again.id).toBe(first.id);
      expect(again.hostId).toBe('host-1');
      expect(await repo.listLiveTorrentsByInfohash(HASH_A)).toHaveLength(1);
    });

    it('points a second renter at the copy the first one already has', async () => {
      await fund('u1', 125);
      await fund('u2', 125);
      roll = 0.99;
      const theirs = await svc.addTorrent('u1', magnet(HASH_A, 'Shared'));
      roll = 0;
      const mine = await svc.addTorrent('u2', magnet(HASH_A, 'Shared'));
      // Two list entries, one physical copy: same host, same infohash.
      expect(mine.id).not.toBe(theirs.id);
      expect(mine.hostId).toBe(theirs.hostId);
      expect(mine.hostId).toBe('host-2');
    });

    it('goes to a live host when the one that had it is down', async () => {
      await fund('u1', 125);
      await fund('u2', 125);
      // Each host gets its own address so one can be down on its own.
      const ENV2: Record<string, string> = { ...ENV, SEEDBOX_RENTAL_JAPAN_ADD_API_URL: 'http://japan.test:9161' };
      repo.hosts = [host(), host({ id: 'host-2', slug: 'japan-1', addApiUrlEnv: 'SEEDBOX_RENTAL_JAPAN_ADD_API_URL' })];
      const two = createRentalService({
        repo,
        env: (n) => ENV2[n],
        fetchImpl: tl.fetch as typeof fetch,
        createPayment: async () => ({ payment: { id: 'x' }, paymentUrl: 'https://coinpayportal.com/pay/x' }),
        isUp: async (baseUrl) => !down.has(baseUrl),
        random: () => roll,
      });
      roll = 0.99;
      expect((await two.addTorrent('u1', magnet(HASH_A, 'A'))).hostId).toBe('host-2');
      down.add('http://japan.test:9161');
      expect((await two.addTorrent('u2', magnet(HASH_A, 'A'))).hostId).toBe('host-1');
    });
  });

  it('takes a bare infohash and sends torlink a magnet for it', async () => {
    await fund('u1', 125);
    const added = await svc.addTorrent('u1', HASH_A.toUpperCase());
    expect(added.infohash).toBe(HASH_A);
    expect(tl.downloads.has(HASH_A)).toBe(true);
    await expect(svc.addTorrent('u1', 'not a hash')).rejects.toMatchObject({ status: 400, message: 'Paste a magnet link or an infohash' });
  });

  it('requires the current terms before buying', async () => {
    await expect(svc.checkout('u1', { gb: 125 })).rejects.toMatchObject({ status: 403 });
    await expect(svc.acceptTerms('u1', 'old')).rejects.toBeInstanceOf(RentalError);
    await svc.acceptTerms('u1', RENTAL_TERMS_VERSION);
    const out = await svc.checkout('u1', { gb: 125 });
    expect(out.amountUsd).toBe(1);
    await expect(svc.checkout('u1', { gb: 7 })).rejects.toMatchObject({ status: 400 });
  });

  it('credits a paid order once, however often the webhook is replayed', async () => {
    await svc.acceptTerms('u1', RENTAL_TERMS_VERSION);
    await svc.checkout('u1', { gb: 500 });
    const first = await svc.handleWebhook({ type: 'payment.confirmed', paymentId: 'pay-1' });
    const again = await svc.handleWebhook({ type: 'payment.confirmed', paymentId: 'pay-1' });
    const forwarded = await svc.handleWebhook({ type: 'payment.forwarded', paymentId: 'pay-1' });
    expect(first.action).toBe('credited');
    expect(again.action).toBe('already_paid');
    expect(forwarded.action).toBe('already_paid');
    expect(await repo.getBalance('u1')).toEqual({ gbPurchased: 500, gbUsed: 0 });
    expect(repo.ledger.filter((l) => l.kind === 'purchase')).toHaveLength(1);
    expect((await svc.handleWebhook({ type: 'payment.confirmed', paymentId: 'nope' })).handled).toBe(false);
  });

  it('does not credit an expired order', async () => {
    await svc.acceptTerms('u1', RENTAL_TERMS_VERSION);
    await svc.checkout('u1', { gb: 125 });
    await svc.handleWebhook({ type: 'payment.expired', paymentId: 'pay-1' });
    expect((await repo.getBalance('u1')).gbPurchased).toBe(0);
  });

  it('refuses adds at a zero balance', async () => {
    await svc.acceptTerms('u1', RENTAL_TERMS_VERSION);
    await expect(svc.addTorrent('u1', magnet(HASH_A))).rejects.toMatchObject({ status: 402 });
    expect(tl.downloads.size).toBe(0);
    repo.balances.set('u1', { gbPurchased: 10, gbUsed: 10 });
    await expect(svc.addTorrent('u1', magnet(HASH_A))).rejects.toMatchObject({ status: 402 });
  });

  it('charges a finished torrent its full size exactly once', async () => {
    await fund('u1', 125);
    const t = await svc.addTorrent('u1', magnet(HASH_A, 'Big'));
    await svc.meterAll();
    expect((await repo.getBalance('u1')).gbUsed).toBe(0);

    tl.finish(HASH_A, 'Big', { 'a.bin': 2_000_000_000, 'sub/b.bin': 500_000_000 });
    await svc.meterAll();
    await svc.meterAll();
    await svc.listTorrents('u1');
    expect(await repo.getBalance('u1')).toEqual({ gbPurchased: 125, gbUsed: 2.5 });
    expect(repo.ledger.filter((l) => l.ref === `torrent:${t.id}`)).toHaveLength(1);
    expect((await repo.chargeTorrent(t.id, 999)).charged).toBe(false);
  });

  it('pauses a renter who ran out and resumes after a top-up', async () => {
    await fund('u1', 125);
    await svc.addTorrent('u1', magnet(HASH_A, 'One'));
    await svc.addTorrent('u1', magnet(HASH_B, 'Two'));
    tl.finish(HASH_A, 'One', 126_000_000_000);
    await svc.meterAll();
    expect(remainingGb(await repo.getBalance('u1'))).toBe(-1);
    expect(tl.controls).toContainEqual({ id: HASH_B, action: 'pause' });
    await expect(svc.addTorrent('u1', magnet(HASH_C))).rejects.toMatchObject({ status: 402 });

    await svc.checkout('u1', { gb: 125 });
    await svc.handleWebhook({ type: 'payment.confirmed', paymentId: 'pay-2' });
    await svc.meterAll();
    expect(tl.controls).toContainEqual({ id: HASH_B, action: 'resume' });
  });

  it('shows and serves each renter only their own torrents', async () => {
    await fund('u1', 125);
    await fund('u2', 125);
    const a = await svc.addTorrent('u1', magnet(HASH_A, 'Mine'));
    await svc.addTorrent('u2', magnet(HASH_B, 'Theirs'));
    tl.finish(HASH_A, 'Mine', 1000);
    tl.finish(HASH_B, 'Theirs', 2000);

    const u1 = await svc.listTorrents('u1');
    const u2 = await svc.listTorrents('u2');
    expect(u1.map((t) => t.name)).toEqual(['Mine']);
    expect(u2.map((t) => t.name)).toEqual(['Theirs']);

    await expect(svc.listFiles('u2', a.id)).rejects.toMatchObject({ status: 404 });
    await expect(svc.downloadFile('u2', a.id, null, { method: 'GET' })).rejects.toMatchObject({ status: 404 });
    await expect(svc.removeTorrent('u2', a.id)).rejects.toMatchObject({ status: 404 });
    await expect(svc.downloadFile('u1', a.id, '../Theirs', { method: 'GET' })).rejects.toMatchObject({ status: 400 });

    const own = await svc.downloadFile('u1', a.id, null, { method: 'GET', range: 'bytes=0-9' });
    expect(own.status).toBe(206);
    expect(own.headers.get('content-range')).toBe('bytes 0-9/1000');
    expect(own.headers.get('content-disposition')).toContain('attachment');
    // The host's tokens never leave the server.
    expect([...own.headers.values()].join(' ')).not.toMatch(/token/);
  });

  it('never serves a later torrent whose name claims another renter\'s files', async () => {
    await fund('u1', 125);
    await fund('u2', 125);
    await svc.addTorrent('u1', magnet(HASH_A, 'Shared'));
    tl.finish(HASH_A, 'Shared', 1000);
    await svc.meterAll();
    // u2 crafts a different torrent with the same name.
    const evil = await svc.addTorrent('u2', magnet(HASH_B, 'Shared'));
    tl.finish(HASH_B, 'Shared', 1000);
    await svc.meterAll();

    expect((await repo.getTorrent(evil.id))?.status).toBe('conflict');
    expect(tl.controls).toContainEqual({ id: HASH_B, action: 'remove' });
    expect(tl.controls).not.toContainEqual({ id: HASH_B, action: 'delete' });
    await expect(svc.listFiles('u2', evil.id)).rejects.toMatchObject({ status: 409 });
    expect((await repo.getBalance('u2')).gbUsed).toBe(0);

    // Removing the conflicting torrent never deletes the files it collided with.
    await svc.removeTorrent('u2', evil.id);
    expect(tl.controls.filter((c) => c.action === 'delete')).toHaveLength(0);
  });

  it('keeps files another renter still holds when one removes the same torrent', async () => {
    await fund('u1', 125);
    await fund('u2', 125);
    const a1 = await svc.addTorrent('u1', magnet(HASH_A, 'Same'));
    const a2 = await svc.addTorrent('u2', magnet(HASH_A, 'Same'));
    await svc.removeTorrent('u1', a1.id);
    expect(tl.controls).toHaveLength(0);
    await svc.removeTorrent('u2', a2.id);
    expect(tl.controls).toContainEqual({ id: HASH_A, action: 'delete' });
  });

  it('keeps a torrent a house lease still seeds when the last renter removes it', async () => {
    // The house seeder reuses a renter's copy for a lease somebody paid for
    // (2026-12-29, hire a seeder). The renter leaving must not delete it.
    await fund('u1', 125);
    const a = await svc.addTorrent('u1', magnet(HASH_A, 'Shared'));
    leased.add(`host-1:${HASH_A}`);
    await svc.removeTorrent('u1', a.id);
    expect(tl.controls).toHaveLength(0);
    expect((await repo.getTorrent(a.id))?.status).toBe('removed');

    // Once the lease is over, a removal deletes as it always did.
    leased.clear();
    const again = await svc.addTorrent('u1', magnet(HASH_A, 'Shared'));
    await svc.removeTorrent('u1', again.id);
    expect(tl.controls).toContainEqual({ id: HASH_A, action: 'delete' });
  });

  it('keeps the torrent when the lease table cannot be read, instead of guessing', async () => {
    await fund('u1', 125);
    const a = await svc.addTorrent('u1', magnet(HASH_A, 'Shared'));
    leased.add('boom');
    await svc.removeTorrent('u1', a.id);
    expect(tl.controls).toHaveLength(0);
  });

  it('does not pause a download a house lease is waiting on, when its renter runs out of GB', async () => {
    await fund('u1', 125);
    await svc.addTorrent('u1', magnet(HASH_A, 'One'));
    await svc.addTorrent('u1', magnet(HASH_B, 'Two'));
    leased.add(`host-1:${HASH_B}`);
    tl.finish(HASH_A, 'One', 126_000_000_000);
    await svc.meterAll();
    expect(remainingGb(await repo.getBalance('u1'))).toBe(-1);
    // The renter's own row is paused, so they are not charged for more, but torlink keeps going for the lease.
    expect(tl.controls.filter((c) => c.action === 'pause')).toHaveLength(0);
    expect((await repo.listTorrentsForUser('u1')).find((t) => t.infohash === HASH_B)?.status).toBe('paused');
  });
});
