/**
 * Download progress for one torrent, on whichever of the account's seedboxes
 * has it.
 *
 * This used to ask the default box only, so a torrent sent to a second box sat
 * at "not found" forever. The list in ./locations.ts says where a torrent went;
 * that box is asked first. A torrent sent before the list existed is looked for
 * on the other boxes, and once found the list is filled in so the next poll goes
 * straight there.
 */

import type { LoadedSeedbox } from './account-config';
import type { SeedboxHttpConfig } from './config';
import { buildAuthHeaders } from './http-transport';
import type { LocationRepo } from './locations';

interface TorlinkDownload {
  id?: string;
  name?: string;
  status?: string;
  progress?: number;
  peers?: number;
  speed?: number;
}
interface TorlinkStatus {
  downloads?: TorlinkDownload[];
  seeds?: TorlinkDownload[];
}

export interface TorrentProgress {
  found: true;
  done: boolean;
  status: string;
  /** 0 to 1. */
  progress: number;
  speed: number;
  peers: number;
  name: string | null;
}

export type BoxAnswer =
  | { kind: 'found'; progress: TorrentProgress }
  | { kind: 'absent' }
  | { kind: 'error'; message: string };

export const PROGRESS_TIMEOUT_MS = 6000;

/** Ask one box's torlink about one infohash. Never throws. */
export async function askBox(
  http: SeedboxHttpConfig,
  infohash: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs: number = PROGRESS_TIMEOUT_MS
): Promise<BoxAnswer> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`${http.baseUrl.replace(/\/+$/, '')}/status`, {
      headers: buildAuthHeaders(http),
      signal: controller.signal,
      cache: 'no-store',
    });
    if (!res.ok) return { kind: 'error', message: `torlink /status returned ${res.status}` };
    const data = (await res.json()) as TorlinkStatus;
    const match = (list?: TorlinkDownload[]): TorlinkDownload | undefined =>
      (list ?? []).find((d) => d.id?.toLowerCase() === infohash);

    const dl = match(data.downloads);
    if (dl) {
      // torlink reports progress as a PERCENT (0-100), not a 0-1 fraction.
      // "done" is driven by status (seeding = fully downloaded).
      const raw = typeof dl.progress === 'number' ? dl.progress : 0;
      return {
        kind: 'found',
        progress: {
          found: true,
          done: dl.status === 'seeding',
          status: dl.status ?? 'downloading',
          progress: Math.max(0, Math.min(1, raw / 100)),
          speed: dl.speed ?? 0,
          peers: dl.peers ?? 0,
          name: dl.name ?? null,
        },
      };
    }
    const seed = match(data.seeds);
    if (seed) {
      return {
        kind: 'found',
        progress: { found: true, done: true, status: 'seeding', progress: 1, speed: 0, peers: 0, name: seed.name ?? null },
      };
    }
    return { kind: 'absent' };
  } catch (error) {
    return { kind: 'error', message: error instanceof Error ? error.message : String(error) };
  } finally {
    clearTimeout(timer);
  }
}

export type ProgressResult =
  | { configured: false }
  | (TorrentProgress & { seedbox: { id: string; name: string | null } })
  | { found: false; error?: string };

export async function findTorrentProgress(input: {
  accountId: string;
  infohash: string;
  boxes: readonly LoadedSeedbox[];
  locations: LocationRepo;
  /** A box the caller already knows (the send answered with it). */
  requestedId?: string | null;
  ask?: (http: SeedboxHttpConfig, infohash: string) => Promise<BoxAnswer>;
}): Promise<ProgressResult> {
  const ask = input.ask ?? ((http, hash) => askBox(http, hash));
  const boxes = input.boxes.filter((b) => b.config.http);
  if (boxes.length === 0) return { configured: false };

  const known = await input.locations.get(input.accountId, input.infohash).catch(() => null);
  const firstId = known?.seedboxId ?? input.requestedId ?? null;
  const first = firstId ? boxes.find((b) => b.id === firstId) : undefined;
  const found = (box: LoadedSeedbox, progress: TorrentProgress): ProgressResult => ({
    ...progress,
    seedbox: { id: box.id, name: box.name },
  });

  let error: string | undefined;
  if (first?.config.http) {
    const answer = await ask(first.config.http, input.infohash);
    if (answer.kind === 'found') return found(first, answer.progress);
    if (answer.kind === 'error') error = answer.message;
  }

  // Not where the list says (or the list has nothing): look on the others, at once.
  const rest = boxes.filter((b) => b !== first);
  const answers = await Promise.all(
    rest.map(async (box) => ({ box, answer: await ask(box.config.http as SeedboxHttpConfig, input.infohash) }))
  );
  const hit = answers.find((a) => a.answer.kind === 'found');
  if (hit && hit.answer.kind === 'found') {
    // Fill the list in, so the next poll asks one box instead of all of them.
    await input.locations
      .put({ accountId: input.accountId, infohash: input.infohash, seedboxId: hit.box.id, name: hit.answer.progress.name })
      .catch(() => undefined);
    return found(hit.box, hit.answer.progress);
  }
  if (!error) {
    const failed = answers.find((a) => a.answer.kind === 'error');
    if (failed && failed.answer.kind === 'error' && answers.every((a) => a.answer.kind === 'error')) error = failed.answer.message;
  }
  // Not in any queue (yet, or already finished and cleared).
  return error ? { found: false, error } : { found: false };
}
