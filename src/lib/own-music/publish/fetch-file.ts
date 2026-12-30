/**
 * Fetch a file somebody named, onto disk. Used for the songs handed to the publish tool:
 * ChatGPT gives each attachment as a short-lived https link, and a person may give one too.
 *
 * The server does the fetching, so the address is checked where it is used: https only, a
 * public address only, and the connection goes to the very address that was checked (the
 * lookup below is the connection's own, so a name cannot answer differently the second
 * time). Each redirect is checked the same way. A size cap ends the transfer.
 */
import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { createWriteStream } from 'node:fs';
import { request, type RequestOptions } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export class FetchFileError extends Error {}

const blocked = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
] as const) blocked.addSubnet(net, bits, 'ipv4');
// Only 2000::/3 is public IPv6; inside it, the ranges that wrap an IPv4 address or are for documents.
const publicV6 = new BlockList();
publicV6.addSubnet('2000::', 3, 'ipv6');
for (const [net, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16]] as const) blocked.addSubnet(net, bits, 'ipv6');

export function isPublicAddress(address: string): boolean {
  const kind = isIP(address);
  if (kind === 4) return !blocked.check(address, 'ipv4');
  if (kind === 6) return publicV6.check(address, 'ipv6') && !blocked.check(address, 'ipv6');
  return false;
}

/** A connection's own name lookup, refusing any name that points inside a private network. */
export const publicLookup: NonNullable<RequestOptions['lookup']> = (hostname, options, callback) => {
  dnsLookup(hostname, { ...options, all: true }, (error, found) => {
    if (error) return callback(error, '', 0);
    const all = found as unknown as LookupAddress[];
    const first = all[0];
    if (!first || !all.every((one) => isPublicAddress(one.address))) return callback(new FetchFileError('That link does not point at a public server'), '', 0);
    if (options.all) return (callback as unknown as (e: null, a: LookupAddress[]) => void)(null, all);
    return callback(null, first.address, first.family);
  });
};

/** The https address, or a refusal a person can read. */
export function checkedUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new FetchFileError('That is not a link');
  }
  if (url.protocol !== 'https:' || url.username || url.password) throw new FetchFileError('Links must be plain https://');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  // A bare address never reaches the lookup, so it is checked here.
  if (isIP(host) && !isPublicAddress(host)) throw new FetchFileError('That link does not point at a public server');
  return url;
}

export async function fetchFile(link: string, to: string, maxBytes: number, timeoutMs = 180_000): Promise<number> {
  const signal = AbortSignal.timeout(timeoutMs);
  let url = checkedUrl(link);
  for (let hop = 0; hop < 5; hop += 1) {
    const target = url;
    const answer = await new Promise<{ next: string } | { bytes: number }>((resolve, reject) => {
      const req = request(target, { lookup: publicLookup, signal, headers: { 'user-agent': 'BitTorrented/1.0', accept: '*/*' } }, (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume();
          return resolve({ next: new URL(res.headers.location, target).toString() });
        }
        if (status !== 200) {
          res.resume();
          return reject(new FetchFileError(`The link answered ${status}`));
        }
        if (Number(res.headers['content-length'] ?? 0) > maxBytes) {
          res.destroy();
          return reject(new FetchFileError('That file is too large'));
        }
        let bytes = 0;
        const count = new Transform({
          transform(chunk: Buffer, _encoding, done) {
            bytes += chunk.length;
            done(bytes > maxBytes ? new FetchFileError('That file is too large') : null, chunk);
          },
        });
        pipeline(res, count, createWriteStream(to)).then(() => resolve({ bytes }), reject);
      });
      req.on('error', reject);
      req.end();
    });
    if ('bytes' in answer) return answer.bytes;
    url = checkedUrl(answer.next);
  }
  throw new FetchFileError('That link redirects too many times');
}
