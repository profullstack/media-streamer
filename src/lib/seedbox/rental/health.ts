/**
 * Is a rental host actually answering right now?
 *
 * A host row with its env values set used to be all "available" meant. On
 * 2026-12-28 one of our four hosts had been down for four days (its daemon never
 * came back after a reboot) and the site still listed it as open and would have
 * sent a renter's torrent to it. Now a host has to answer its own /health before
 * it is shown as open or picked for a new torrent.
 *
 * /health is torlink's unauthenticated liveness route, so this never sends the
 * token. Answers are cached briefly per host: the public listing is hit on every
 * page view and must not turn into a probe storm against our own boxes.
 */

export interface HealthProbe {
  (baseUrl: string): Promise<boolean>;
}

export const HEALTH_TIMEOUT_MS = 2500;
export const HEALTH_TTL_MS = 30_000;

export function createHealthProbe(
  fetchImpl: typeof fetch,
  now: () => number = Date.now,
  ttlMs: number = HEALTH_TTL_MS,
  timeoutMs: number = HEALTH_TIMEOUT_MS
): HealthProbe {
  const cache = new Map<string, { at: number; up: Promise<boolean> }>();

  async function ask(baseUrl: string): Promise<boolean> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(`${baseUrl.replace(/\/+$/, '')}/health`, {
        signal: controller.signal,
        cache: 'no-store',
      });
      return res.ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  return (baseUrl) => {
    const hit = cache.get(baseUrl);
    if (hit && now() - hit.at < ttlMs) return hit.up;
    // The promise is cached, not the value, so a burst of callers shares one probe.
    const up = ask(baseUrl);
    cache.set(baseUrl, { at: now(), up });
    return up;
  };
}
