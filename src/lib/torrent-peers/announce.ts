/**
 * Ask trackers who is in a swarm. A scrape gives two numbers; only an announce gives
 * addresses, and announcing puts the caller on the list too, so each announce is followed
 * by `stopped`, which takes us off it again.
 *
 * Tracker addresses come from magnets people paste, so every connection goes only to a
 * public address, checked at the moment it is used.
 */
import { randomBytes, randomInt } from 'node:crypto';
import dgram from 'node:dgram';
import { lookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { isPublicAddress, publicLookup } from '@/lib/own-music/publish/fetch-file';

export interface Endpoint {
  ip: string;
  port: number;
}

/** The port we give trackers. Nothing listens on it: we only want to read the list. */
export const ASKING_PORT = 6881;
const WANT = 100;
const MAX_ANSWER = 256 * 1024;

type Bencoded = number | Buffer | Bencoded[] | Map<string, Bencoded>;

/** A small bencode reader. Throws on anything malformed. */
export function bdecode(data: Buffer): Bencoded {
  let at = 0;
  const until = (stop: number): string => {
    const end = data.indexOf(stop, at);
    if (end < 0) throw new Error('truncated');
    const text = data.toString('latin1', at, end);
    at = end + 1;
    return text;
  };
  const read = (depth: number): Bencoded => {
    if (depth > 20 || at >= data.length) throw new Error('malformed');
    const kind = data[at];
    if (kind === 0x69) {
      at += 1;
      const number = Number(until(0x65));
      if (!Number.isFinite(number)) throw new Error('malformed');
      return number;
    }
    if (kind === 0x6c) {
      at += 1;
      const list: Bencoded[] = [];
      while (data[at] !== 0x65) list.push(read(depth + 1));
      at += 1;
      return list;
    }
    if (kind === 0x64) {
      at += 1;
      const map = new Map<string, Bencoded>();
      while (data[at] !== 0x65) {
        const key = read(depth + 1);
        if (!Buffer.isBuffer(key)) throw new Error('malformed');
        map.set(key.toString('latin1'), read(depth + 1));
      }
      at += 1;
      return map;
    }
    const length = Number(until(0x3a));
    if (!Number.isInteger(length) || length < 0 || at + length > data.length) throw new Error('malformed');
    at += length;
    return data.subarray(at - length, at);
  };
  return read(0);
}

function v6(bytes: Buffer): string {
  const groups: string[] = [];
  for (let at = 0; at < 16; at += 2) groups.push(bytes.readUInt16BE(at).toString(16));
  return groups.join(':');
}

/** Compact peers: 4 (or 16) address bytes and a port each. */
export function compactPeers(data: Buffer, width: 4 | 16): Endpoint[] {
  const out: Endpoint[] = [];
  for (let at = 0; at + width + 2 <= data.length; at += width + 2) {
    const address = data.subarray(at, at + width);
    out.push({ ip: width === 4 ? [...address].join('.') : v6(address), port: data.readUInt16BE(at + width) });
  }
  return out;
}

/** The peers in an HTTP tracker's answer, in any of the three shapes trackers use. */
export function peersFromAnswer(body: Buffer): Endpoint[] | null {
  try {
    const answer = bdecode(body);
    if (!(answer instanceof Map) || answer.has('failure reason')) return null;
    const out: Endpoint[] = [];
    const peers = answer.get('peers');
    if (Buffer.isBuffer(peers)) out.push(...compactPeers(peers, 4));
    else if (Array.isArray(peers)) {
      for (const peer of peers) {
        if (!(peer instanceof Map)) continue;
        const ip = peer.get('ip');
        const port = peer.get('port');
        if (Buffer.isBuffer(ip) && typeof port === 'number') out.push({ ip: ip.toString('latin1'), port });
      }
    }
    const peers6 = answer.get('peers6');
    if (Buffer.isBuffer(peers6)) out.push(...compactPeers(peers6, 16));
    return out;
  } catch {
    return null;
  }
}

const percent = (bytes: Buffer): string => [...bytes].map((byte) => `%${byte.toString(16).padStart(2, '0')}`).join('');

function httpGet(url: string, timeoutMs: number): Promise<Buffer | null> {
  return new Promise((resolve) => {
    const send = url.startsWith('https:') ? httpsRequest : httpRequest;
    const req = send(url, { lookup: publicLookup, signal: AbortSignal.timeout(timeoutMs), headers: { 'user-agent': 'BitTorrented/1.0' } }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        return resolve(null);
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_ANSWER) {
          res.destroy();
          return resolve(null);
        }
        chunks.push(chunk);
      });
      res.on('end', () => resolve(Buffer.concat(chunks)));
      res.on('error', () => resolve(null));
    });
    req.on('error', () => resolve(null));
    req.end();
  });
}

async function announceHttp(tracker: string, infohash: string, peerId: Buffer, timeoutMs: number): Promise<Endpoint[] | null> {
  const url = (event: string, want: number): string =>
    `${tracker}${tracker.includes('?') ? '&' : '?'}info_hash=${percent(Buffer.from(infohash, 'hex'))}&peer_id=${percent(peerId)}` +
    `&port=${ASKING_PORT}&uploaded=0&downloaded=0&left=1&compact=1&numwant=${want}&event=${event}`;
  const body = await httpGet(url('started', WANT), timeoutMs);
  if (!body) return null;
  void httpGet(url('stopped', 0), timeoutMs);
  return peersFromAnswer(body);
}

/** BEP 15 over IPv4: connect, announce, then say we stopped. */
async function announceUdp(host: string, port: number, infohash: string, peerId: Buffer, timeoutMs: number): Promise<Endpoint[] | null> {
  const found = await Promise.race([
    lookup(host, 4).catch(() => null),
    new Promise<null>((resolve) => setTimeout(() => resolve(null), timeoutMs).unref()),
  ]);
  if (!found || !isPublicAddress(found.address)) return null;
  return new Promise((resolve) => {
    const socket = dgram.createSocket('udp4');
    const transaction = randomInt(2 ** 32);
    let connection: Buffer | null = null;
    let settled = false;
    const finish = (peers: Endpoint[] | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(again);
      // `stopped` is one datagram; close once it has left.
      if (peers && connection) socket.send(announce(3, 0), port, found.address, () => socket.close());
      else socket.close();
      resolve(peers);
    };
    const connect = Buffer.alloc(16);
    connect.writeBigUInt64BE(0x41727101980n, 0);
    connect.writeUInt32BE(transaction, 12);
    const announce = (event: number, want: number): Buffer => {
      const out = Buffer.alloc(98);
      connection?.copy(out, 0);
      out.writeUInt32BE(1, 8);
      out.writeUInt32BE(transaction, 12);
      Buffer.from(infohash, 'hex').copy(out, 16);
      peerId.copy(out, 36);
      out.writeBigUInt64BE(1n, 64); // left
      out.writeUInt32BE(event, 80);
      out.writeUInt32BE(peerId.readUInt32BE(16), 88);
      out.writeInt32BE(want, 92);
      out.writeUInt16BE(ASKING_PORT, 96);
      return out;
    };
    const send = (): void => socket.send(connection ? announce(2, WANT) : connect, port, found.address, (error) => error && finish(null));
    const timer = setTimeout(() => finish(null), timeoutMs);
    // Datagrams get lost: ask once more half way through.
    const again = setInterval(send, Math.ceil(timeoutMs / 2));
    socket.on('error', () => finish(null));
    socket.on('message', (reply, from) => {
      if (from.address !== found.address || reply.length < 8 || reply.readUInt32BE(4) !== transaction) return;
      const action = reply.readUInt32BE(0);
      if (action === 0 && reply.length >= 16 && !connection) {
        connection = Buffer.from(reply.subarray(8, 16));
        send();
      } else if (action === 1 && reply.length >= 20) finish(compactPeers(reply.subarray(20), 4));
      else if (action === 3) finish(null);
    });
    send();
  });
}

/** One tracker's list, or null when it did not answer. Never throws. */
export async function announce(tracker: string, infohash: string, timeoutMs = 4000): Promise<Endpoint[] | null> {
  try {
    const url = new URL(tracker);
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (isIP(host) && !isPublicAddress(host)) return null;
    const peerId = Buffer.concat([Buffer.from('-BT0100-'), randomBytes(12)]);
    if (url.protocol === 'udp:') return url.port ? await announceUdp(host, Number(url.port), infohash, peerId, timeoutMs) : null;
    if (url.protocol === 'http:' || url.protocol === 'https:') return await announceHttp(tracker, infohash, peerId, timeoutMs);
    return null;
  } catch {
    return null;
  }
}
