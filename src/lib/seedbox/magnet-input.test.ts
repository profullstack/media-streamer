import { describe, expect, it } from 'vitest';

import { DEFAULT_MAGNET_TRACKERS, infohashFromText, magnetFromInfohash, shareableMagnet, toMagnet } from './magnet-input';
import { parseMagnet } from './shares/magnet';

const HEX = '7abd242bcc039e5fdb4d042d664bd35acf980820';
// The same 20 bytes in base32.
const B32 = 'PK6SIK6MAOPF7W2NAQWWMS6TLLHZQCBA';

describe('infohashFromText', () => {
  it('reads a 40 character hex hash, whatever its case or padding', () => {
    expect(infohashFromText(HEX)).toBe(HEX);
    expect(infohashFromText(`  ${HEX.toUpperCase()}\n`)).toBe(HEX);
    expect(infohashFromText(`urn:btih:${HEX}`)).toBe(HEX);
  });

  it('reads the 32 character base32 form as the same hash', () => {
    expect(infohashFromText(B32)).toBe(HEX);
    expect(infohashFromText(B32.toLowerCase())).toBe(HEX);
  });

  it('is null for anything that is not exactly a hash', () => {
    expect(infohashFromText('')).toBeNull();
    expect(infohashFromText(HEX.slice(1))).toBeNull();
    expect(infohashFromText(`${HEX}0`)).toBeNull();
    expect(infohashFromText('g'.repeat(40))).toBeNull();
    expect(infohashFromText(`magnet:?xt=urn:btih:${HEX}`)).toBeNull();
    expect(infohashFromText(`https://example.test/${HEX}`)).toBeNull();
    expect(infohashFromText(42)).toBeNull();
  });
});

describe('magnetFromInfohash', () => {
  it('builds a magnet the parser reads back as the same torrent', () => {
    const magnet = magnetFromInfohash(HEX.toUpperCase(), 'Some Album (2025)');
    expect(parseMagnet(magnet)).toEqual({ infohash: HEX, name: 'Some Album (2025)' });
    expect(magnet.startsWith(`magnet:?xt=urn:btih:${HEX}&dn=Some%20Album%20(2025)&tr=`)).toBe(true);
  });

  it('carries every default tracker, and an HTTP one first for hosts without UDP', () => {
    const params = new URLSearchParams(magnetFromInfohash(HEX).slice('magnet:?'.length));
    expect(params.getAll('tr')).toEqual([...DEFAULT_MAGNET_TRACKERS]);
    expect(params.getAll('tr')[0]).toMatch(/^https?:/);
    expect(params.has('dn')).toBe(false);
  });
});

describe('toMagnet', () => {
  it('passes a magnet link through untouched apart from the trim', () => {
    const magnet = `magnet:?xt=urn:btih:${HEX}&dn=x&tr=udp%3A%2F%2Ft.test%3A1`;
    expect(toMagnet(`  ${magnet} `)).toBe(magnet);
  });

  it('turns a bare hash into a magnet with trackers', () => {
    const magnet = toMagnet(HEX);
    expect(magnet).toBe(magnetFromInfohash(HEX));
    expect(parseMagnet(magnet as string)?.infohash).toBe(HEX);
  });

  it('is null for text that is neither', () => {
    expect(toMagnet('hello')).toBeNull();
    expect(toMagnet(undefined)).toBeNull();
    expect(toMagnet(HEX.slice(0, 39))).toBeNull();
  });
});

describe('shareableMagnet', () => {
  it('adds the default trackers to a magnet that has none', () => {
    const out = shareableMagnet(`magnet:?xt=urn:btih:${HEX}&dn=x`);
    expect(new URLSearchParams(out.slice('magnet:?'.length)).getAll('tr')).toEqual([...DEFAULT_MAGNET_TRACKERS]);
    expect(parseMagnet(out)).toEqual({ infohash: HEX, name: 'x' });
  });

  it('leaves a magnet that already names a tracker exactly as it is', () => {
    const magnet = `magnet:?xt=urn:btih:${HEX}&tr=udp%3A%2F%2Ft.test%3A1`;
    expect(shareableMagnet(magnet)).toBe(magnet);
  });

  it('does not touch something it cannot read as a magnet', () => {
    expect(shareableMagnet('not a magnet')).toBe('not a magnet');
  });
});
