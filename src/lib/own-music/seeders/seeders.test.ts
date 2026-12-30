import { createHash } from 'node:crypto';
import net from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sendPayout } from './index';
import { callerIp, earnedUsd, isPublicIPv4, monthlyKeptUsd, nextCheckHours, paying, poolPrice, readJoin, yearProgress } from './rules';
import { provePiece, readPieces, type Pieces } from './wire';

const PIECE = 32 * 1024;
const content = Buffer.alloc(PIECE + 20_000, 'songs ');
const sha = (data: Buffer): Buffer => createHash('sha1').update(data).digest();
const hashes = Buffer.concat([sha(content.subarray(0, PIECE)), sha(content.subarray(PIECE))]);
const info = Buffer.concat([
  Buffer.from(
    `d5:filesld6:lengthi${PIECE}e4:pathl1:aeed6:lengthi20000e4:pathl1:beee4:name4:band12:piece lengthi${PIECE}e6:pieces${hashes.length}:`
  ),
  hashes,
  Buffer.from('e'),
]);
const torrent = Buffer.concat([Buffer.from('d8:announce3:url4:info'), info, Buffer.from('e')]);

let server: net.Server | null = null;
afterEach(() => server?.close());

/** A small BitTorrent seeder on a real socket. */
async function seeder(
  pieces: Pieces,
  options: {
    data?: Buffer;
    bits?: number;
    silent?: boolean;
    hash?: string;
  } = {}
): Promise<number> {
  const data = options.data ?? content;
  const frame = (id: number, body = Buffer.alloc(0)): Buffer => {
    const head = Buffer.alloc(5);
    head.writeUInt32BE(body.length + 1, 0);
    head[4] = id;
    return Buffer.concat([head, body]);
  };
  server = net.createServer((socket) => {
    socket.on('error', () => undefined);
    let buffered = Buffer.alloc(0);
    let shaken = false;
    socket.on('data', (chunk: Buffer) => {
      if (options.silent) return;
      buffered = Buffer.concat([buffered, chunk]);
      if (!shaken) {
        if (buffered.length < 68) return;
        shaken = true;
        socket.write(Buffer.concat([buffered.subarray(0, 28), Buffer.from(options.hash ?? pieces.infohash, 'hex'), Buffer.alloc(20, 1)]));
        socket.write(frame(5, Buffer.from([options.bits ?? 0xc0])));
        buffered = buffered.subarray(68);
      }
      while (buffered.length >= 4 && buffered.length >= 4 + buffered.readUInt32BE(0)) {
        const length = buffered.readUInt32BE(0);
        const id = buffered[4];
        const body = buffered.subarray(5, 4 + length);
        if (id === 2) socket.write(frame(1));
        if (id === 6 && options.bits !== 0) {
          const at = body.readUInt32BE(0) * PIECE + body.readUInt32BE(4);
          socket.write(frame(7, Buffer.concat([body.subarray(0, 8), data.subarray(at, at + body.readUInt32BE(8))])));
        }
        buffered = buffered.subarray(4 + length);
      }
    });
  });
  await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
  return (server.address() as net.AddressInfo).port;
}

describe('the wire check', () => {
  const pieces = readPieces(torrent) as Pieces;
  const prove = (port: number, piece?: number) => provePiece({ host: '127.0.0.1', port }, pieces, { timeoutMs: 600, piece });

  it('reads the piece table of a torrent', () => {
    expect(pieces).toMatchObject({
      pieceLength: PIECE,
      totalBytes: content.length,
      infohash: sha(info).toString('hex'),
    });
    expect(readPieces(Buffer.from('not a torrent'))).toBeNull();
  });

  it('passes a seeder that sends the right bytes, the short last piece too', async () => {
    const port = await seeder(pieces);
    expect(await prove(port, 0)).toMatchObject({ ok: true });
    expect(await prove(port, 1)).toMatchObject({ ok: true });
  });

  it('fails wrong data, a missing piece, another torrent, silence and a closed port', async () => {
    expect(await prove(await seeder(pieces, { data: Buffer.alloc(content.length, 1) }))).toMatchObject({
      ok: false,
      why: 'sent wrong data',
    });
    server?.close();
    expect(await prove(await seeder(pieces, { bits: 0 }))).toMatchObject({
      ok: false,
      why: 'does not have all of it yet',
    });
    server?.close();
    expect(await prove(await seeder(pieces, { hash: 'b'.repeat(40) }))).toMatchObject({ ok: false, why: 'answered for another torrent' });
    server?.close();
    const quiet = await seeder(pieces, { silent: true });
    expect(await prove(quiet)).toMatchObject({
      ok: false,
      why: 'connected, but no BitTorrent answer',
    });
    server?.close();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await prove(quiet)).toMatchObject({
      ok: false,
      why: 'could not connect: is the port open?',
    });
  });
});

describe('what a check earns', () => {
  const base = { share: 1, catalogueUsd: 3, before: 1, now: 1 };
  it('pays a month of everything at the price, a share for less, and only for time both checks saw', () => {
    expect(earnedUsd({ ...base, hours: 7.2 })).toBeCloseTo(0.03, 6);
    expect(earnedUsd({ ...base, hours: 7.2, share: 0.1 })).toBeCloseTo(0.003, 6);
    expect(earnedUsd({ ...base, hours: 7.2, before: 0 })).toBe(0);
    expect(earnedUsd({ ...base, hours: 7.2, now: 0.5 })).toBeCloseTo(0.015, 6);
    expect(earnedUsd({ ...base, hours: 500 })).toBe(earnedUsd({ ...base, hours: 12 }));
  });
  it('is not paying while closed or while the cap is zero', () => {
    const settings = {
      open: true,
      catalogueUsd: 3,
      feeBps: 500,
      monthlyCapUsd: 25,
      minPayoutUsd: 1,
      maxSeeders: 5,
      payoutsOn: true,
      passOffer: false,
      ownIps: [],
    };
    expect(paying(settings)).toBe(true);
    expect(monthlyKeptUsd(1, settings)).toBeCloseTo(2.85, 6);
    expect(paying({ ...settings, monthlyCapUsd: 0 })).toBe(false);
    expect(paying({ ...settings, open: false })).toBe(false);
    expect(paying({ ...settings, payoutsOn: false })).toBe(false);
  });
  it('shares one pool once the full price would pass it', () => {
    const pool = { catalogueUsd: 3, monthlyCapUsd: 5 };
    expect(poolPrice(pool, 0)).toBe(3);
    expect(poolPrice(pool, 1)).toBe(3);
    expect(poolPrice(pool, 2)).toBe(2.5);
    expect(poolPrice(pool, 10) * 10).toBeCloseTo(5, 9);
  });
  it('gives the pass after a year of mostly passed checks, not before', () => {
    const year = { since: '2027-01-31T00:00:00.000Z', passed: 95, sampled: 100 };
    expect(yearProgress(year, new Date('2028-01-30T00:00:00Z')).earned).toBe(false);
    expect(yearProgress(year, new Date('2028-02-01T00:00:00Z')).earned).toBe(true);
    expect(yearProgress({ ...year, passed: 80 }, new Date('2028-02-01T00:00:00Z')).earned).toBe(false);
    expect(yearProgress({ since: null, passed: 0, sampled: 0 }).earned).toBe(false);
  });
  it('checks inside the time it will pay for', () => {
    expect(nextCheckHours(0, () => 0.999)).toBeLessThan(12);
    expect(nextCheckHours(8, () => 0)).toBe(20);
  });
});

describe('signing up', () => {
  const good = {
    email: 'a@b.co',
    network: 'USDC_POL',
    payoutAddress: `0x${'a'.repeat(40)}`,
    port: 51413,
    infohashes: 'all',
  };
  it('takes a good form and explains a bad one', () => {
    expect(readJoin(good)).toMatchObject({ port: 51413, infohashes: null });
    for (const bad of [
      { email: 'x' },
      { network: 'BTC' },
      { network: 'USDC_SOL' },
      { port: 0 },
      { infohashes: [] },
      { infohashes: ['zz'] },
    ]) {
      expect(typeof readJoin({ ...good, ...bad })).toBe('string');
    }
  });
  it('dials only the public internet, and trusts only the last hop', () => {
    for (const ip of ['10.0.0.1', '127.0.0.1', '192.168.1.4', '172.20.0.1', '169.254.169.254', '100.64.0.1', '224.0.0.1', '::1', 'x'])
      expect(isPublicIPv4(ip), ip).toBe(false);
    expect(isPublicIPv4('8.8.8.8')).toBe(true);
    expect(callerIp(new Headers({ 'x-forwarded-for': '1.1.1.1, 8.8.4.4' }))).toBe('8.8.4.4');
    expect(callerIp(new Headers())).toBeNull();
  });
});

describe('sending a payout', () => {
  const payout = {
    id: 'p',
    address: '0x',
    network: 'USDC_POL',
    amount_usd: '1.25',
  };
  const answer = (status: number, body: unknown) => vi.fn(async () => Response.json(body, { status })) as unknown as typeof fetch;
  it('never calls a payment failed when the money may have left', async () => {
    vi.stubEnv('COINPAYPORTAL_API_KEY', 'k');
    expect(await sendPayout(payout, 'a@b.co', answer(201, { success: true, payout: { id: '1', tx_hash: '0xt' } }))).toMatchObject({
      status: 'sent',
      tx: '0xt',
    });
    expect((await sendPayout(payout, 'a@b.co', answer(423, { success: false, error: 'locked' }))).status).toBe('failed');
    expect((await sendPayout(payout, 'a@b.co', answer(422, { success: false, payout: { id: '1' } }))).status).toBe('unknown');
    expect((await sendPayout(payout, 'a@b.co', answer(502, null))).status).toBe('unknown');
    const broken = vi.fn(async () => Promise.reject(new Error('reset'))) as unknown as typeof fetch;
    expect((await sendPayout(payout, 'a@b.co', broken)).status).toBe('unknown');
    vi.unstubAllEnvs();
  });
});
