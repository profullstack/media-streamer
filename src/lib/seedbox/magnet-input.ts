/**
 * What somebody pastes when they mean "this torrent": a magnet link, or just
 * its infohash.
 *
 * An infohash is the torrent. A magnet is that hash with a name and trackers
 * around it, so a bare hash can always be turned into one, and asking a person
 * to go and find a magnet for a hash they already hold is busywork (Anthony,
 * 2026-12-29: "let me paste a hash in addition to .torrent and magnet link ...
 * you can dynamically create the magnet link").
 *
 * A plain module with no server imports, so the forms can use it too.
 */

import { parseMagnet } from './shares/magnet';

/**
 * Trackers put on a magnet we build from a bare hash. A magnet with none only
 * works where the client has DHT, and our seedbox hosts cannot all reach it
 * (UDP is filtered on some of them), so the list leads with HTTP(S) trackers
 * and keeps a few UDP ones for clients that can use them. Deliberately short:
 * every tracker is announced to, and a long list of dead ones only slows a
 * start.
 */
export const DEFAULT_MAGNET_TRACKERS: readonly string[] = [
  'http://tracker.opentrackr.org:1337/announce',
  'https://tracker.tamersunion.org:443/announce',
  'udp://tracker.opentrackr.org:1337/announce',
  'udp://open.stealth.si:80/announce',
  'udp://tracker.torrent.eu.org:451/announce',
];

/**
 * The infohash in a pasted string, as 40 lower-case hex characters, or null.
 * Takes the 40 character hex form, the 32 character base32 form, and either
 * one with a `urn:btih:` in front. Not a magnet: see {@link toMagnet}.
 */
export function infohashFromText(text: unknown): string | null {
  if (typeof text !== 'string') return null;
  const bare = text.trim().replace(/^urn:btih:/i, '');
  if (!/^[0-9a-f]{40}$/i.test(bare) && !/^[a-z2-7]{32}$/i.test(bare)) return null;
  // parseMagnet already knows both encodings; one decoder is enough.
  return parseMagnet(`magnet:?xt=urn:btih:${bare}`)?.infohash ?? null;
}

/** A magnet for an infohash, with a display name when there is one. */
export function magnetFromInfohash(
  infohash: string,
  name?: string | null,
  trackers: readonly string[] = DEFAULT_MAGNET_TRACKERS
): string {
  const parts = [`xt=urn:btih:${infohash.toLowerCase()}`];
  const dn = name?.trim();
  if (dn) parts.push(`dn=${encodeURIComponent(dn)}`);
  for (const tracker of trackers) parts.push(`tr=${encodeURIComponent(tracker)}`);
  return `magnet:?${parts.join('&')}`;
}

/**
 * A magnet from whatever was pasted: a magnet link is passed through trimmed, a
 * bare infohash becomes a magnet with the default trackers, anything else is
 * null. Whether a passed-through magnet is a usable v1 magnet is still the
 * caller's check (parseMagnet), as it was.
 */
export function toMagnet(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const text = input.trim();
  if (/^magnet:\?/i.test(text)) return text;
  const infohash = infohashFromText(text);
  return infohash ? magnetFromInfohash(infohash) : null;
}

/**
 * The magnet to hand a person who asked to copy one. A magnet that names no
 * tracker gets the default ones, so it works in a client without DHT; one that
 * already has trackers is left exactly as it is.
 */
export function shareableMagnet(magnet: string): string {
  const text = magnet.trim();
  if (/[?&]tr=/i.test(text)) return text;
  const parsed = parseMagnet(text);
  if (!parsed) return text;
  const extra = DEFAULT_MAGNET_TRACKERS.map((tracker) => `tr=${encodeURIComponent(tracker)}`).join('&');
  return `${text}${text.includes('?') && !text.endsWith('?') ? '&' : ''}${extra}`;
}
