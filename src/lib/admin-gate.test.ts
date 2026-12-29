import { afterEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

// The database answer is stubbed: only the user id 'admin-1' is an admin.
vi.mock('@/lib/admin', () => ({
  checkUserAdmin: vi.fn(async (id: string) => ({ isAdmin: id === 'admin-1', source: id === 'admin-1' ? 'user_profiles' : null })),
}));

// Likewise the plan: only the user id 'paid-1' has an active one.
vi.mock('@/lib/subscription/check', () => ({
  isSubscriptionActive: vi.fn(async (id: string) => ({ active: id === 'paid-1', tier: id === 'paid-1' ? 'premium' : 'trial', expired: id !== 'paid-1', trialExpired: id !== 'paid-1', expiresAt: null })),
}));

const { accessTokenOf, carryAccess, isAdminRequest, isSignInPath, requestAccess, resetAccessCache } = await import('./admin-gate');
const { proxy } = await import('@/proxy');

const cookies = (token?: string) => ({
  get: (name: string) =>
    token && name === 'sb-auth-token' ? { value: encodeURIComponent(JSON.stringify({ access_token: token, refresh_token: 'r' })) } : undefined,
});

/** Supabase's /auth/v1/user: token "admin-token" is user admin-1, "member-token" a paying member, anything else invalid. */
function stubSupabase() {
  vi.stubEnv('SUPABASE_URL', 'https://db.test');
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', 'anon');
  const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
    const auth = new Headers(init?.headers).get('authorization');
    if (auth === 'Bearer admin-token') return Response.json({ id: 'admin-1' });
    if (auth === 'Bearer member-token') return Response.json({ id: 'member-1' });
    if (auth === 'Bearer paid-token') return Response.json({ id: 'paid-1' });
    return new Response('{}', { status: 401 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  resetAccessCache();
});

describe('admin gate', () => {
  it('keeps sign-in reachable and signup closed', () => {
    expect(isSignInPath('/login')).toBe(true);
    expect(isSignInPath('/api/auth/callback')).toBe(true);
    expect(isSignInPath('/signup')).toBe(false);
    expect(isSignInPath('/loginx')).toBe(false);
    // Sign in with CoinPay / nixamp: the OAuth round trip, and nothing else under /api/v1.
    expect(isSignInPath('/api/v1/coinpay/oauth/start')).toBe(true);
    expect(isSignInPath('/api/v1/coinpay/oauth/callback')).toBe(true);
    expect(isSignInPath('/api/v1/nixamp/oauth/callback')).toBe(true);
    expect(isSignInPath('/api/v1/coinpay/connection')).toBe(false);
    expect(isSignInPath('/api/v1/nixamp/connection')).toBe(false);
  });

  it('reads the token from the session cookie or a bearer header', () => {
    expect(accessTokenOf(cookies('abc'), null)).toBe('abc');
    expect(accessTokenOf(cookies(), 'Bearer xyz')).toBe('xyz');
    expect(accessTokenOf(cookies(), null)).toBeNull();
    expect(accessTokenOf({ get: () => ({ value: 'not json' }) }, null)).toBeNull();
  });

  it('lets in an admin, and refuses a paying member, a bad token and no token', async () => {
    stubSupabase();
    expect(await isAdminRequest(cookies('admin-token'), null)).toBe(true);
    expect(await isAdminRequest(cookies('member-token'), null)).toBe(false);
    expect(await isAdminRequest(cookies('forged-token'), null)).toBe(false);
    expect(await isAdminRequest(cookies(), null)).toBe(false);
  });

  it('counts any verified account as a member, and only checkUserAdmin as an admin', async () => {
    stubSupabase();
    expect(await requestAccess(cookies('admin-token'), null)).toEqual({ member: true, admin: true, paid: true });
    expect(await requestAccess(cookies('member-token'), null)).toEqual({ member: true, admin: false, paid: false });
    expect(await requestAccess(cookies('paid-token'), null)).toEqual({ member: true, admin: false, paid: true });
    expect(await requestAccess(cookies('forged-token'), null)).toEqual({ member: false, admin: false, paid: false });
    expect(await requestAccess(cookies(), null)).toEqual({ member: false, admin: false, paid: false });
  });

  it('treats a plan lookup that fails as no plan, not as no account', async () => {
    stubSupabase();
    const access = await requestAccess(
      cookies('member-token-2'),
      'Bearer member-token',
      async () => ({ isAdmin: false }),
      async () => {
        throw new Error('database down');
      }
    );
    expect(access).toEqual({ member: true, admin: false, paid: false });
  });

  it('through the gate: paid features are an upgrade without a plan and served with one', async () => {
    stubSupabase();
    const as = (token: string, path: string) =>
      proxy(new NextRequest(`https://bittorrented.com${path}`, { headers: { authorization: `Bearer ${token}` } }));

    const page = await as('member-token', '/live-tv');
    expect(page.status).toBe(307);
    expect(page.headers.get('location')).toBe('https://bittorrented.com/pricing?upgrade=live-tv');
    const api = await as('member-token', '/api/account/seedboxes');
    expect(api.status).toBe(402);
    expect(await api.json()).toMatchObject({ error: 'paid_plan_required', feature: 'seedboxes', upgradeUrl: '/pricing' });

    for (const p of ['/live-tv', '/seedboxes', '/live', '/api/account/seedboxes', '/api/iptv/playlists', '/rss', '/news', '/finance']) {
      const r = await as('paid-token', p);
      expect([402, 410, 503], p).not.toContain(r.status);
      expect(r.headers.get('location') ?? '', p).not.toContain('/pricing');
    }

    // A plan opens the member's own tools, not the index or the lines we used to resell.
    for (const p of ['/dht', '/search', '/api/torrent-search', '/iptv', '/live-tv/rent-out', '/api/iptv/shares', '/api/seedbox/shares', '/radio']) {
      expect((await as('paid-token', p)).status, p).toBe(410);
    }

    // Anyone can join a party; the home page is what the membership includes.
    expect([402, 410]).not.toContain((await as('member-token', '/watch-party')).status);
    const home = await as('member-token', '/');
    expect(home.headers.get('location')).toBe('https://bittorrented.com/features');
  });

  it('fails closed when Supabase cannot be reached', async () => {
    vi.stubEnv('SUPABASE_URL', 'https://db.test');
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', 'anon');
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('down'); }));
    expect(await isAdminRequest(cookies('unreachable-token'), null)).toBe(false);
  });

  describe('when Supabase does not answer', () => {
    const MINUTE = 60_000;
    /** Supabase answers for the admin until `down` is set; then it times out or errors. */
    function flaky() {
      vi.stubEnv('SUPABASE_URL', 'https://db.test');
      vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', 'anon');
      const state = { down: null as null | 'throws' | 503, calls: 0 };
      vi.stubGlobal(
        'fetch',
        vi.fn(async (_url: string, init?: RequestInit) => {
          state.calls += 1;
          if (state.down === 'throws') throw new Error('timeout');
          if (state.down === 503) return new Response('upstream connect error', { status: 503 });
          const auth = new Headers(init?.headers).get('authorization');
          return auth === 'Bearer admin-token' || auth === 'Bearer admin-token-2' ? Response.json({ id: 'admin-1' }) : new Response('{}', { status: 401 });
        })
      );
      return state;
    }
    const ADMIN = { member: true, admin: true, paid: true };
    const NOBODY = { member: false, admin: false, paid: false };

    it('does not remember a timeout as "not a member": the next request asks again and gets in', async () => {
      const supabase = flaky();
      supabase.down = 'throws';
      expect(await requestAccess(cookies('admin-token'), null)).toEqual(NOBODY);
      // Supabase is back a moment later. A cached "nobody" would have lasted a minute.
      supabase.down = null;
      expect(await requestAccess(cookies('admin-token'), null)).toEqual(ADMIN);
    });

    it('keeps a signed-in admin signed in through an outage, by timeout or by 5xx', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const supabase = flaky();
      expect(await requestAccess(cookies('admin-token'), null)).toEqual(ADMIN);

      // The minute's cache runs out while Supabase is not answering.
      vi.setSystemTime(Date.now() + 2 * MINUTE);
      supabase.down = 'throws';
      expect(await requestAccess(cookies('admin-token'), null)).toEqual(ADMIN);
      supabase.down = 503;
      expect(await requestAccess(cookies('admin-token'), null)).toEqual(ADMIN);
      // Each of those asked Supabase again: the outage answer is never cached.
      expect(supabase.calls).toBe(3);

      // Not for ever: fifteen minutes after Supabase last vouched for it, it is nobody.
      vi.setSystemTime(Date.now() + 14 * MINUTE);
      expect(await requestAccess(cookies('admin-token'), null)).toEqual(NOBODY);
    });

    it('gives a token nobody ever vouched for nothing, outage or not', async () => {
      const supabase = flaky();
      supabase.down = 'throws';
      expect(await requestAccess(cookies('forged-token'), null)).toEqual(NOBODY);
      expect(await isAdminRequest(cookies('forged-token'), null)).toBe(false);
    });

    it('lets a "no" from Supabase end what an outage was keeping', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const supabase = flaky();
      expect(await requestAccess(cookies('admin-token'), null)).toEqual(ADMIN);
      vi.setSystemTime(Date.now() + 2 * MINUTE);
      // Signed out everywhere: Supabase now refuses the token.
      vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 401 })));
      expect(await requestAccess(cookies('admin-token'), null)).toEqual(NOBODY);
      vi.setSystemTime(Date.now() + 2 * MINUTE);
      vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('timeout'); }));
      expect(await requestAccess(cookies('admin-token'), null)).toEqual(NOBODY);
      expect(supabase.calls).toBe(1);
    });

    it('carries what was known of a session to the token it was refreshed into', async () => {
      const supabase = flaky();
      expect(await requestAccess(cookies('admin-token'), null)).toEqual(ADMIN);
      // The proxy refreshed the session; Supabase stops answering before the new token is checked.
      carryAccess('admin-token', 'admin-token-2');
      supabase.down = 'throws';
      expect(await requestAccess(cookies('admin-token-2'), null)).toEqual(ADMIN);
      // A token with no history behind it gets nothing from the carry.
      carryAccess('forged-token', 'forged-token-2');
      expect(await requestAccess(cookies('forged-token-2'), null)).toEqual(NOBODY);
    });
  });

  it('lets an admin in on an hour-old login: the session is refreshed first, then checked', async () => {
    vi.stubEnv('SUPABASE_URL', 'https://db.test');
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', 'anon');
    const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const expired = `${b64({ alg: 'none' })}.${b64({ sub: 'admin-1', exp: Math.floor(Date.now() / 1000) - 3600 })}.sig`;
    const fresh = `${b64({ alg: 'none' })}.${b64({ sub: 'admin-1', exp: Math.floor(Date.now() / 1000) + 3600 })}.sig`;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (String(url).includes('/auth/v1/token')) {
          return Response.json({ access_token: fresh, refresh_token: 'rotated', expires_in: 3600, expires_at: 0, token_type: 'bearer', user: { id: 'admin-1' } });
        }
        const auth = new Headers(init?.headers).get('authorization');
        return auth === `Bearer ${fresh}` ? Response.json({ id: 'admin-1' }) : new Response('{}', { status: 401 });
      })
    );
    const cookie = encodeURIComponent(JSON.stringify({ access_token: expired, refresh_token: 'old' }));
    const res = await proxy(new NextRequest('https://bittorrented.com/dht', { headers: { cookie: `sb-auth-token=${cookie}` } }));
    expect([503, 410]).not.toContain(res.status); // admins see every route: neither the notice nor 410
    expect(res.headers.get('set-cookie')).toContain('sb-auth-token='); // the rotated tokens are kept
  });

  it('through the gate: the site for a member (legal mode applies), every route for an admin', async () => {
    stubSupabase();
    const as = (token: string, path: string) =>
      proxy(new NextRequest(`https://bittorrented.com${path}`, { headers: { authorization: `Bearer ${token}` } }));
    const member = await as('member-token', '/account');
    expect(member.status).not.toBe(503);
    expect(member.headers.get('location') ?? '').not.toContain('/invite-only');
    expect((await as('member-token', '/dht')).status).toBe(410); // legal mode still applies to members
    const stranger = await as('forged-token', '/account');
    expect(stranger.status).toBe(307);
    expect(stranger.headers.get('location')).toMatch(/\/invite-only$/);
    for (const p of ['/dht', '/torrents', '/']) {
      const r = await as('admin-token', p);
      expect([503, 410], p).not.toContain(r.status); // admins see every route
      expect(r.headers.get('location') ?? '', p).not.toContain('/pricing');
      expect(r.headers.get('location') ?? '', p).not.toContain('/invite-only');
    }
  });
});

describe('admin gate: cast tokens (a Chromecast has no cookie)', () => {
  async function token(userId: string) {
    vi.stubEnv('CAST_TOKEN_SECRET', 'admin-gate-cast-secret');
    const { createCastToken } = await import('@/lib/cast/token');
    return encodeURIComponent((await createCastToken(userId)).token);
  }
  const SEGMENT = 'https://bittorrented.com/api/stream/hls/segment?infohash=a&fileIndex=0&sessionId=s&file=segment0.ts';

  it("accepts an admin's token on a media route only", async () => {
    const { isAdminCastRequest } = await import('./admin-gate');
    const admin = await token('admin-1');
    expect(await isAdminCastRequest(`${SEGMENT}&ct=${admin}`)).toBe(true);
    expect(await isAdminCastRequest(`https://bittorrented.com/api/torrents?ct=${admin}`)).toBe(false);
  });

  it("refuses a member's token, a forged one and none", async () => {
    const { isAdminCastRequest } = await import('./admin-gate');
    expect(await isAdminCastRequest(`${SEGMENT}&ct=${await token('member-1')}`)).toBe(false);
    expect(await isAdminCastRequest(`${SEGMENT}&ct=${Buffer.from('admin-1.9999999999').toString('base64url')}.${'A'.repeat(43)}`)).toBe(false);
    expect(await isAdminCastRequest(SEGMENT)).toBe(false);
  });

  it('gets a member cast past the invite-only gate, and no one without a valid token', async () => {
    const crkey = 'Mozilla/5.0 (X11; Linux armv7l) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/80.0.3987.162 Safari/537.36 CrKey/1.56.500000';
    const call = async (url: string) =>
      proxy(new NextRequest(url, { headers: { 'user-agent': crkey, 'x-forwarded-for': '24.1.2.3' } }));
    expect((await call(`${SEGMENT}&ct=${await token('admin-1')}`)).status).not.toBe(401);
    expect((await call(`${SEGMENT}&ct=${await token('member-1')}`)).status).toBe(410); // in, but legal mode
    expect((await call(SEGMENT)).status).toBe(401);
  });
});
