/**
 * Bencode, the writing half.
 *
 * The site only ever read torrents (src/lib/seedbox/torrent-file.ts scans one
 * without decoding it). Making a torrent in the browser needs the other
 * direction, and it needs it exact: the infohash is a SHA-1 over these bytes,
 * so a dictionary whose keys are not in byte order, or a string measured in
 * characters instead of bytes, is a torrent no other client agrees exists.
 *
 * No dependency and no Buffer: this runs in the browser.
 */

export type Bencodable = number | string | Uint8Array | Bencodable[] | { [key: string]: Bencodable };

const encoder = new TextEncoder();

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const shared = Math.min(a.length, b.length);
  for (let i = 0; i < shared; i += 1) {
    const diff = (a[i] as number) - (b[i] as number);
    if (diff !== 0) return diff;
  }
  return a.length - b.length;
}

function collect(value: Bencodable, out: Uint8Array[]): void {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new Error('bencode: only whole numbers can be written');
    out.push(encoder.encode(`i${value}e`));
    return;
  }
  if (typeof value === 'string' || value instanceof Uint8Array) {
    const bytes = typeof value === 'string' ? encoder.encode(value) : value;
    out.push(encoder.encode(`${bytes.length}:`), bytes);
    return;
  }
  if (Array.isArray(value)) {
    out.push(encoder.encode('l'));
    for (const item of value) collect(item, out);
    out.push(encoder.encode('e'));
    return;
  }
  // Keys are byte strings and sort as bytes, not as JavaScript strings: the
  // two orders differ as soon as a key leaves ASCII.
  const keys = Object.keys(value)
    .map((key) => ({ key, bytes: encoder.encode(key) }))
    .sort((a, b) => compareBytes(a.bytes, b.bytes));
  out.push(encoder.encode('d'));
  for (const { key, bytes } of keys) {
    out.push(encoder.encode(`${bytes.length}:`), bytes);
    collect(value[key] as Bencodable, out);
  }
  out.push(encoder.encode('e'));
}

export function concatBytes(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

export function bencode(value: Bencodable): Uint8Array {
  const parts: Uint8Array[] = [];
  collect(value, parts);
  return concatBytes(parts);
}
