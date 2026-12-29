import { describe, expect, it } from 'vitest';

import { anyOf, chooseSeedbox, infohashOf, type TorrentLocation } from './locations';

const HASH = 'a'.repeat(40);
const boxes = [{ id: 'box-1' }, { id: 'box-2' }, { id: 'box-3' }];
const at = (seedboxId: string): TorrentLocation => ({ accountId: 'acct', infohash: HASH, seedboxId, name: null });

describe('infohashOf', () => {
  it('reads a v1 infohash, lower-cased', () => {
    expect(infohashOf(`magnet:?xt=urn:btih:${HASH.toUpperCase()}&dn=x`)).toBe(HASH);
  });

  it('is null for anything that is not a magnet we can key on', () => {
    expect(infohashOf('not a magnet')).toBeNull();
    expect(infohashOf('magnet:?dn=no-hash')).toBeNull();
  });
});

describe('anyOf', () => {
  it('spreads over the whole list and never runs off the end', () => {
    expect(anyOf(boxes, () => 0)?.id).toBe('box-1');
    expect(anyOf(boxes, () => 0.5)?.id).toBe('box-2');
    expect(anyOf(boxes, () => 0.999999)?.id).toBe('box-3');
    // A random source that misbehaves and returns 1 must not index past the end.
    expect(anyOf(boxes, () => 1)?.id).toBe('box-3');
    expect(anyOf([], () => 0)).toBeNull();
  });
});

describe('chooseSeedbox', () => {
  it('picks any box at random when nothing was asked for', () => {
    expect(chooseSeedbox({ boxes, existing: null, random: () => 0 })).toEqual({ box: { id: 'box-1' }, already: false });
    expect(chooseSeedbox({ boxes, existing: null, random: () => 0.99 })).toEqual({ box: { id: 'box-3' }, already: false });
  });

  it('uses the box the owner named', () => {
    expect(chooseSeedbox({ boxes, existing: null, requestedId: 'box-2', random: () => 0 })?.box.id).toBe('box-2');
  });

  it('refuses a named box that is not one of theirs, instead of using another', () => {
    expect(chooseSeedbox({ boxes, existing: null, requestedId: 'someone-elses', random: () => 0 })).toBeNull();
  });

  it('keeps a torrent where it already is: no second copy on another box', () => {
    const again = chooseSeedbox({ boxes, existing: at('box-3'), random: () => 0 });
    expect(again).toEqual({ box: { id: 'box-3' }, already: true });
    // Even when the owner now names a different box.
    expect(chooseSeedbox({ boxes, existing: at('box-3'), requestedId: 'box-1' })?.box.id).toBe('box-3');
  });

  it('chooses afresh when the box that had it is gone', () => {
    const fresh = chooseSeedbox({ boxes, existing: at('deleted-box'), random: () => 0.5 });
    expect(fresh).toEqual({ box: { id: 'box-2' }, already: false });
  });

  it('is null with no boxes at all', () => {
    expect(chooseSeedbox({ boxes: [], existing: null })).toBeNull();
  });
});
