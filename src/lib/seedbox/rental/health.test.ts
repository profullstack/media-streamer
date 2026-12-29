import { describe, expect, it } from 'vitest';

import { createHealthProbe } from './health';

describe('rental host health probe', () => {
  it('asks /health without a token and caches the answer per host', async () => {
    const seen: { url: string; auth: string | null }[] = [];
    let clock = 1_000;
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      seen.push({ url, auth: new Headers(init?.headers).get('authorization') });
      return new Response('{"ok":true}', { status: 200 });
    }) as unknown as typeof fetch;
    const isUp = createHealthProbe(fetchImpl, () => clock, 30_000);

    expect(await isUp('http://a.test:9161/')).toBe(true);
    expect(await isUp('http://a.test:9161/')).toBe(true);
    expect(seen).toEqual([{ url: 'http://a.test:9161/health', auth: null }]);

    // Another host is its own entry; an expired entry is asked again.
    expect(await isUp('http://b.test:9161')).toBe(true);
    clock += 30_001;
    expect(await isUp('http://a.test:9161/')).toBe(true);
    expect(seen.map((s) => s.url)).toEqual([
      'http://a.test:9161/health',
      'http://b.test:9161/health',
      'http://a.test:9161/health',
    ]);
  });

  it('is down on a refused connection, a non-2xx answer or a timeout', async () => {
    const refuse = (async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;
    expect(await createHealthProbe(refuse)('http://a.test:9161')).toBe(false);

    const bad = (async () => new Response('nope', { status: 502 })) as unknown as typeof fetch;
    expect(await createHealthProbe(bad)('http://a.test:9161')).toBe(false);

    const hang = ((_url: string, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      })) as unknown as typeof fetch;
    expect(await createHealthProbe(hang, Date.now, 30_000, 20)('http://a.test:9161')).toBe(false);
  });

  it('shares one probe between callers that ask at the same moment', async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return new Response('ok');
    }) as unknown as typeof fetch;
    const isUp = createHealthProbe(fetchImpl);
    await Promise.all([isUp('http://a.test:9161'), isUp('http://a.test:9161'), isUp('http://a.test:9161')]);
    expect(calls).toBe(1);
  });
});
