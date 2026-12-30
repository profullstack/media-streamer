/**
 * A torrent's file, read straight from one of our own seedboxes.
 *
 * "Broadcast with Nixamp" gives the member's server a link per song, and that
 * link used to fetch the song from the torrent's swarm inside this process. On
 * 2026-12-30 it answered 503 to every song of a torrent that four of our
 * seedboxes were seeding whole, and the broadcast sat at "32 pending" with
 * nothing copied. The bytes are on disk one hop away: ask for them there first,
 * and leave the swarm for a torrent none of our boxes has.
 */
import { connectHost, processEnv } from '@/lib/seedbox/rental/hosts';
import { supabaseRentalRepo } from '@/lib/seedbox/rental/repository';
import { TorlinkClient, type TorlinkTorrent } from '@/lib/seedbox/rental/torlink';

/** The part of a seedbox this reads. */
export interface SourceBox {
  id: string;
  status(): Promise<Map<string, TorlinkTorrent> | null>;
  fetchFile(path: string, options: { method: 'GET'; signal?: AbortSignal }): Promise<Response | null>;
}

const KNOWN_MS = 30_000;
/** How long a box may take to start answering. The body may take as long as it needs. */
const ANSWER_MS = 15_000;

export function createSeedboxSource(boxes: () => Promise<SourceBox[]>, now: () => number = Date.now) {
  const known = new Map<string, { at: number; ids: Promise<Set<string>> }>();

  /** The torrents a box holds whole. Kept briefly: a broadcast asks once per song. */
  function complete(box: SourceBox): Promise<Set<string>> {
    const held = known.get(box.id);
    if (held && now() - held.at < KNOWN_MS) return held.ids;
    const ids = box.status().then(
      (listed) => new Set([...(listed?.values() ?? [])].filter((entry) => entry.complete).map((entry) => entry.infohash)),
      () => new Set<string>()
    );
    known.set(box.id, { at: now(), ids });
    return ids;
  }

  /** The whole file from the first box that has it at exactly this size, or null. */
  return async function open(file: { infohash: string; path: string; size: number }, signal?: AbortSignal): Promise<Response | null> {
    const infohash = file.infohash.toLowerCase();
    const all = await boxes();
    const held = await Promise.all(all.map(async (box) => ((await complete(box)).has(infohash) ? box : null)));
    for (const box of held) {
      if (!box) continue;
      const slow = new AbortController();
      const stop = (): void => slow.abort();
      signal?.addEventListener('abort', stop);
      const timer = setTimeout(stop, ANSWER_MS);
      try {
        const response = await box.fetchFile(file.path, { method: 'GET', signal: slow.signal });
        // A box answering with another length holds something else under that name.
        if (response?.ok && response.body && Number(response.headers.get('content-length')) === file.size) return response;
        await response?.body?.cancel().catch(() => undefined);
      } catch {
        // The next box may answer.
      } finally {
        clearTimeout(timer);
      }
      signal?.removeEventListener('abort', stop);
    }
    return null;
  };
}

/** From our own pool. */
export const openFromSeedbox = createSeedboxSource(async () => {
  const fetchImpl: typeof fetch = (...args) => fetch(...args);
  return (await supabaseRentalRepo.listHosts()).flatMap((host) => {
    const conn = connectHost(host, processEnv);
    if (!conn) return [];
    const client = new TorlinkClient(conn, fetchImpl);
    return [{ id: host.id, status: () => client.status(), fetchFile: (path: string, options: { method: 'GET'; signal?: AbortSignal }) => client.fetchFile(path, options) }];
  });
});
