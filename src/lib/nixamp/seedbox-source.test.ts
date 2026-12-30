import { describe, expect, it, vi } from 'vitest';
import type { TorlinkTorrent } from '@/lib/seedbox/rental/torlink';
import { createSeedboxSource, type SourceBox } from './seedbox-source';

const HASH = 'a'.repeat(40);
const file = { infohash: HASH.toUpperCase(), path: 'Album/01 Song.mp3', size: 4 };

function box(id: string, complete: boolean, answer: () => Promise<Response | null>): SourceBox & { asked: () => number } {
  const fetchFile = vi.fn(answer);
  return {
    id,
    status: async () => new Map([[HASH, { infohash: HASH, complete } as TorlinkTorrent]]),
    fetchFile,
    asked: () => fetchFile.mock.calls.length,
  };
}
const song = (length = 4) => async () => new Response('song', { headers: { 'content-length': String(length) } });

describe('a song read from our seedboxes', () => {
  it('comes from the first box that has the torrent whole', async () => {
    const half = box('half', false, song());
    const whole = box('whole', true, song());
    const response = await createSeedboxSource(async () => [half, whole])(file);
    expect(await response?.text()).toBe('song');
    expect([half.asked(), whole.asked()]).toEqual([0, 1]);
  });

  it('passes over a box that fails, answers an error or holds another size', async () => {
    const down = box('down', true, async () => {
      throw new TypeError('fetch failed');
    });
    const missing = box('missing', true, async () => new Response('no', { status: 404 }));
    const other = box('other', true, song(9));
    const good = box('good', true, song());
    expect(await (await createSeedboxSource(async () => [down, missing, other, good])(file))?.text()).toBe('song');
  });

  it('says so when none has it, so the swarm can be asked', async () => {
    expect(await createSeedboxSource(async () => [box('half', false, song())])(file)).toBeNull();
    expect(await createSeedboxSource(async () => [])(file)).toBeNull();
  });
});
