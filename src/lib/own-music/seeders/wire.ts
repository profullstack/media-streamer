/**
 * Does this address really hold this torrent? Connect as any BitTorrent peer
 * would, ask for one random piece, and check it against the hash in our own
 * .torrent. Nothing the other side says is believed, only the bytes.
 *
 * Plain TCP, protocol version 1. A client set to accept ONLY encrypted
 * connections hangs up on this, and the page says to allow both.
 */
import { createHash, randomBytes, randomInt } from 'node:crypto';
import net from 'node:net';
import { spanEnd } from '@/lib/seedbox/torrent-file';

const PROTOCOL = Buffer.from('\x13BitTorrent protocol', 'latin1');
const BLOCK = 16 * 1024;
const MAX_MESSAGE = BLOCK + 64 * 1024;

export interface Pieces {
  infohash: string;
  pieceLength: number;
  totalBytes: number;
  /** 20 bytes of SHA-1 per piece. */
  hashes: Buffer;
}

/** The piece table of a v1 .torrent, or null. */
export function readPieces(torrent: Buffer): Pieces | null {
  try {
    const infoAt = torrent.indexOf('4:info');
    if (infoAt < 0) return null;
    const start = infoAt + 6;
    const info = torrent.subarray(start, spanEnd(torrent, start));
    let pieceLength = 0;
    let hashes: Buffer | null = null;
    let totalBytes = 0;
    const number = (at: number, end: number): number => Number(info.toString('ascii', at + 1, end - 1));
    const text = (at: number, end: number): Buffer => info.subarray(info.indexOf(0x3a, at) + 1, end);
    const walk = (at: number, each: (key: string, start: number, end: number) => void): void => {
      for (let cursor = at + 1; info[cursor] !== 0x65;) {
        const keyEnd = spanEnd(info, cursor);
        const end = spanEnd(info, keyEnd);
        each(text(cursor, keyEnd).toString('latin1'), keyEnd, end);
        cursor = end;
      }
    };
    walk(0, (key, at, end) => {
      if (key === 'piece length') pieceLength = number(at, end);
      else if (key === 'pieces') hashes = Buffer.from(text(at, end));
      else if (key === 'length') totalBytes = number(at, end);
      else if (key === 'files') {
        for (let cursor = at + 1; info[cursor] !== 0x65; cursor = spanEnd(info, cursor)) {
          walk(cursor, (name, from, to) => {
            if (name === 'length') totalBytes += number(from, to);
          });
        }
      }
    });
    const table = hashes as Buffer | null;
    if (!table || !(pieceLength > 0) || !(totalBytes > 0) || table.length !== Math.ceil(totalBytes / pieceLength) * 20) return null;
    return {
      infohash: createHash('sha1').update(info).digest('hex'),
      pieceLength,
      totalBytes,
      hashes: table,
    };
  } catch {
    return null;
  }
}

export interface Proof {
  ok: boolean;
  /** A short sentence for the seeder. */
  why: string;
}

const uint = (...values: number[]): Buffer => {
  const out = Buffer.alloc(values.length * 4);
  values.forEach((value, at) => out.writeUInt32BE(value, at * 4));
  return out;
};
const message = (id: number, body: Buffer = Buffer.alloc(0)): Buffer => Buffer.concat([uint(body.length + 1), Buffer.from([id]), body]);

/** Fetch one random piece of the torrent from host:port and check its hash. Never throws. */
export function provePiece(
  target: { host: string; port: number },
  torrent: Pieces,
  options: { timeoutMs?: number; piece?: number } = {}
): Promise<Proof> {
  const count = torrent.hashes.length / 20;
  const piece = options.piece ?? randomInt(count);
  const size = piece === count - 1 ? torrent.totalBytes - piece * torrent.pieceLength : torrent.pieceLength;
  const blocks = Math.ceil(size / BLOCK);

  return new Promise((resolve) => {
    const socket = net.connect({ host: target.host, port: target.port });
    let connected = false;
    let shaken = false;
    let asked = false;
    let has = false;
    let buffered = Buffer.alloc(0);
    const data = Buffer.alloc(size);
    const got = new Set<number>();
    let settled = false;

    const finish = (ok: boolean, why: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(dialTimer);
      socket.destroy();
      resolve({ ok, why });
    };
    const timer = setTimeout(
      () =>
        finish(
          false,
          !shaken ? 'connected, but no BitTorrent answer' : has ? 'did not send the piece in time' : 'does not have all of it yet'
        ),
      options.timeoutMs ?? 40_000
    );
    const dialTimer = setTimeout(
      () => {
        if (!connected) finish(false, 'could not connect: is the port open?');
      },
      Math.min(8_000, options.timeoutMs ?? 8_000)
    );

    socket.on('connect', () => {
      connected = true;
      socket.write(
        Buffer.concat([PROTOCOL, Buffer.alloc(8), Buffer.from(torrent.infohash, 'hex'), Buffer.from('-BT0100-'), randomBytes(12)])
      );
    });
    socket.on('error', () => finish(false, connected ? 'the connection broke' : 'could not connect: is the port open?'));
    socket.on('close', () =>
      finish(false, shaken ? 'hung up before sending the piece' : 'hung up: torrent not loaded, or only encrypted connections allowed')
    );

    const request = (): void => {
      if (asked) return;
      asked = true;
      for (let at = 0; at < blocks; at += 1) {
        socket.write(message(6, uint(piece, at * BLOCK, Math.min(BLOCK, size - at * BLOCK))));
      }
    };

    const handle = (id: number, body: Buffer): void => {
      if (id === 5) has = Boolean((body[piece >> 3] ?? 0) & (0x80 >> (piece & 7)));
      else if (id === 4 && body.length === 4) has ||= body.readUInt32BE(0) === piece;
      else if (id === 0) asked = false;
      else if (id === 1) request();
      else if (id === 7 && body.length > 8 && body.readUInt32BE(0) === piece) {
        const offset = body.readUInt32BE(4);
        const block = body.subarray(8);
        if (offset % BLOCK !== 0 || block.length !== Math.min(BLOCK, size - offset)) return finish(false, 'sent a malformed block');
        block.copy(data, offset);
        got.add(offset);
        if (got.size === blocks) {
          const good = createHash('sha1')
            .update(data)
            .digest()
            .equals(torrent.hashes.subarray(piece * 20, piece * 20 + 20));
          finish(good, good ? 'sent a correct piece' : 'sent wrong data');
        }
      }
    };

    socket.on('data', (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      if (!shaken) {
        if (buffered.length < 68) return;
        if (!buffered.subarray(0, 20).equals(PROTOCOL)) return finish(false, 'something else answers on that port');
        if (buffered.subarray(28, 48).toString('hex') !== torrent.infohash) return finish(false, 'answered for another torrent');
        shaken = true;
        buffered = buffered.subarray(68);
        socket.write(message(2));
      }
      while (!settled && buffered.length >= 4) {
        const length = buffered.readUInt32BE(0);
        if (length > MAX_MESSAGE) return finish(false, 'sent a malformed message');
        if (buffered.length < 4 + length) return;
        if (length > 0) handle(buffered[4] as number, Buffer.from(buffered.subarray(5, 4 + length)));
        buffered = buffered.subarray(4 + length);
      }
    });
  });
}
