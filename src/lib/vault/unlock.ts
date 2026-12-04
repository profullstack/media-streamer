/**
 * In-process unlock sessions: userId -> data key, with a TTL.
 *
 * The data key lives ONLY here: never in the database, Redis, disk, logs, error
 * reports or process.env. A restart empties the store, so every user's sealed
 * secrets are locked again until they unlock. One store per process, pinned on
 * globalThis so Next.js route bundles share it.
 */

import { UnlockStore, parseTtl, UNLOCK_DEFAULT_TTL_SECONDS } from '@profullstack/sealed-secrets';

const KEY = Symbol.for('bittorrented.vault.unlockStore');
const IDS = Symbol.for('bittorrented.vault.unlockedIds');

type WithStore = typeof globalThis & { [KEY]?: UnlockStore; [IDS]?: Set<string> };

/** Who is unlocked right now (UnlockStore cannot list its sessions), for the deploy handoff. */
function unlockedIds(): Set<string> {
  const g = globalThis as WithStore;
  if (!g[IDS]) g[IDS] = new Set();
  return g[IDS]!;
}

export function unlockStore(): UnlockStore {
  const g = globalThis as WithStore;
  if (!g[KEY]) {
    const store = new UnlockStore();
    store.onChange((userId, unlocked) => {
      if (unlocked) unlockedIds().add(userId);
      else unlockedIds().delete(userId);
    });
    g[KEY] = store;
  }
  return g[KEY]!;
}

/** Test hook: drop the store as a restart would. */
export function resetUnlockStoreForTests(): void {
  const g = globalThis as WithStore;
  g[KEY]?.lockAll();
  delete g[KEY];
  delete g[IDS];
}

export type HandoffSession = { userId: string; dek: string; expiresAt: number };

/**
 * Every live unlock, for handing to the next process on a deploy (./handoff.ts).
 * Leaves this process unlocked; the old container stops right after.
 */
export function exportSessions(): HandoffSession[] {
  const store = unlockStore();
  const out: HandoffSession[] = [];
  for (const userId of unlockedIds()) {
    const key = store.get(userId);
    const expiresAt = Date.parse(store.status(userId).expiresAt ?? '');
    if (!key || !Number.isFinite(expiresAt)) {
      unlockedIds().delete(userId);
      continue;
    }
    out.push({ userId, dek: Buffer.from(key).toString('base64'), expiresAt });
  }
  return out;
}

/**
 * Take one unlock from the previous process with its ORIGINAL expiry: never
 * extended, and skipped when less than a minute is left (the store's minimum
 * TTL would otherwise extend it). False = skipped.
 */
export function importSession(userId: string, dek: Uint8Array, expiresAt: number, now: number = Date.now()): boolean {
  if (!/^[0-9a-f-]{36}$/i.test(userId) || dek.length !== 32 || !Number.isFinite(expiresAt)) return false;
  const left = Math.floor((expiresAt - now) / 1000);
  if (left < 60) return false;
  unlockStore().unlock(userId, new Uint8Array(dek), left);
  return true;
}

/** The user's data key while unlocked, else null. Do not keep it past the current job. */
export function dataKeyFor(userId: string): Uint8Array | null {
  return unlockStore().get(userId);
}

/** Accepts "8h"/"7d"/seconds; default 8h, max 7d. */
export function ttlSeconds(input: unknown): number {
  if (input == null || input === '') return UNLOCK_DEFAULT_TTL_SECONDS;
  return parseTtl(String(input));
}
