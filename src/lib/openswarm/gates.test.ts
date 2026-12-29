/**
 * Every gate a hire-a-seeder route has to pass, with the site as it really is:
 * offline to strangers (site-offline.ts), in legal mode (legal-mode.ts), members
 * only (proxy.ts). The market and its API are a paid feature; the hub record,
 * the CoinPay webhook and the house seeder's cron call have to reach their
 * routes without a member's session, because none of their callers has one.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

// Only 'admin-1' is an admin, and only 'paid-1' has a plan.
vi.mock('@/lib/admin', () => ({
  checkUserAdmin: vi.fn(async (id: string) => ({ isAdmin: id === 'admin-1', source: null })),
}));
vi.mock('@/lib/subscription/check', () => ({
  isSubscriptionActive: vi.fn(async (id: string) => ({ active: id === 'paid-1', tier: 'premium', expired: id !== 'paid-1', trialExpired: false, expiresAt: null })),
}));

const { LEGAL_MODE, PAID_FEATURES, accessFor, legallyServed, paidFeatureFor } = await import('@/lib/legal-mode');
const { SITE_OFFLINE, stillServed } = await import('@/lib/site-offline');
const { isPublicPath, proxy } = await import('@/proxy');

/** Supabase's /auth/v1/user: two real members, and every other token (a cron secret, say) is nobody. */
function stubSupabase(): void {
  vi.stubEnv('SUPABASE_URL', 'https://db.test');
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', 'anon');
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init?: RequestInit) => {
      const auth = new Headers(init?.headers).get('authorization');
      if (auth === 'Bearer member-token') return Response.json({ id: 'member-1' });
      if (auth === 'Bearer paid-token') return Response.json({ id: 'paid-1' });
      return new Response('{}', { status: 401 });
    })
  );
}

const call = (path: string, init: { method?: string; token?: string; agent?: string } = {}) =>
  proxy(
    new NextRequest(`https://bittorrented.com${path}`, {
      method: init.method ?? 'GET',
      headers: {
        ...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
        // No browser string unless a test names one: the crawl gateway charges a
        // Chrome that does not send what a real Chrome sends, which is its own test.
        ...(init.agent ? { 'user-agent': init.agent } : {}),
        'x-forwarded-for': `${Math.random().toString(36).slice(2)}.1.1.1`, // a caller of its own, so no shared rate limit
      },
    })
  );

/** The request carried on to the route. */
const through = (res: Response): boolean => res.status === 200 && res.headers.get('x-middleware-next') === '1';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('hire a seeder behind the gates', () => {
  it('is tested against the site as it is: offline to strangers and in legal mode', () => {
    expect(SITE_OFFLINE).toBe(true);
    expect(LEGAL_MODE).toBe(true);
  });

  it('is a paid feature, page and API alike', () => {
    const feature = PAID_FEATURES.find((f) => f.key === 'hire-a-seeder');
    expect(feature).toMatchObject({ label: 'Hire a seeder', href: '/swarm', prefixes: ['/swarm', '/api/openswarm'] });
    for (const p of ['/swarm', '/swarm/sha256%3Aabc', '/api/openswarm/hire', '/api/openswarm/pay2seed/offers', '/api/openswarm/pay2seed/offers/x/checkout', '/api/openswarm/hub']) {
      expect(paidFeatureFor(p)?.key, p).toBe('hire-a-seeder');
      expect(accessFor(p), p).toBe('paid');
    }
    // A lookalike is not the feature.
    expect(paidFeatureFor('/swarming')).toBeNull();
    expect(paidFeatureFor('/api/openswarmx')).toBeNull();
  });

  it('turns a stranger away from the market and its API', async () => {
    stubSupabase();
    const page = await call('/swarm');
    expect(page.status).toBe(307);
    expect(page.headers.get('location')).toBe('https://bittorrented.com/invite-only');
    expect((await call('/api/openswarm/pay2seed/offers')).status).toBe(401);
    expect((await call('/api/openswarm/hire', { method: 'POST' })).status).toBe(401);
  });

  it('answers a member without a plan with the upgrade, and serves a member with one', async () => {
    stubSupabase();
    const page = await call('/swarm', { token: 'member-token' });
    expect(page.status).toBe(307);
    expect(page.headers.get('location')).toBe('https://bittorrented.com/pricing?upgrade=hire-a-seeder');
    const api = await call('/api/openswarm/hire', { method: 'POST', token: 'member-token' });
    expect(api.status).toBe(402);
    expect(await api.json()).toMatchObject({ error: 'paid_plan_required', feature: 'hire-a-seeder', upgradeUrl: '/pricing' });

    for (const [path, method] of [
      ['/swarm', 'GET'],
      ['/swarm/sha256%3Aabc', 'GET'],
      ['/api/openswarm/hire', 'POST'],
      ['/api/openswarm/pay2seed/offers/sha256%3Aabc/checkout', 'POST'],
    ] as const) {
      expect(through(await call(path, { method, token: 'paid-token' })), path).toBe(true);
    }
  });

  it('keeps the hub record public: it is where a client of the protocol looks first', async () => {
    stubSupabase();
    const path = '/.well-known/openswarm-hub.json';
    expect(stillServed(path)).toBe(true);
    expect(legallyServed(path)).toBe(true);
    expect(isPublicPath(path)).toBe(true);
    expect(paidFeatureFor(path)).toBeNull();
    expect(through(await call(path))).toBe(true);
    expect(through(await call(path, { agent: 'openswarm-client/0.1' }))).toBe(true);
  });

  it('lets CoinPay reach the one webhook with no session', async () => {
    stubSupabase();
    const path = '/api/webhooks/coinpayportal';
    expect(stillServed(path)).toBe(true);
    expect(legallyServed(path)).toBe(true);
    expect(isPublicPath(path)).toBe(true);
    expect(through(await call(path, { method: 'POST', agent: 'CoinPay-Webhook/1.0' }))).toBe(true);
  });

  it('lets the scheduler reach the house seeder with CRON_SECRET, which is not a member token', async () => {
    stubSupabase();
    const path = '/api/cron/openswarm-house';
    expect(stillServed(path)).toBe(true);
    expect(legallyServed(path)).toBe(true);
    expect(isPublicPath(path)).toBe(true);
    expect(paidFeatureFor(path)).toBeNull();
    expect(through(await call(path, { method: 'POST', token: 'the-cron-secret', agent: 'curl/8.5.0' }))).toBe(true);
    // The proxy only lets it reach the route; the route is what checks the secret.
    expect(through(await call(path, { method: 'POST', agent: 'curl/8.5.0' }))).toBe(true);
    // Nothing else under /api/cron was opened by this.
    expect(stillServed('/api/cron/refresh-iptv')).toBe(false);
    expect(legallyServed('/api/cron/refresh-iptv')).toBe(false);
  });
});
