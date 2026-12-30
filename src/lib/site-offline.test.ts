import { describe, expect, it } from 'vitest';
import { NextRequest } from 'next/server';
import { proxy } from '@/proxy';
import { SITE_OFFLINE, openWhileInviteOnly, stillServed } from './site-offline';

const get = (path: string) => proxy(new NextRequest(`https://bittorrented.com${path}`));

describe('bittorrented.com offline, invite only', () => {
  it('is switched off', () => {
    expect(SITE_OFFLINE).toBe(true);
  });

  it('sends every other page to the invite-only screen', async () => {
    // Without an admin session; /login stays reachable so an admin can sign in (admin-gate.test.ts).
    for (const path of ['/', '/search?q=x', '/dht', '/torrents/abc', '/account', '/live-tv', '/watch-party']) {
      const res = await get(path);
      expect(res.status).toBe(307);
      // Absolute, or Next.js answers 500 "Invalid URL" in production.
      expect(res.headers.get('location')).toBe('https://bittorrented.com/invite-only');
    }
  });

  it('shows a stranger what a plan costs and opens, and nothing behind it', async () => {
    for (const path of ['/pricing', '/features', '/pricing?upgrade=live-tv']) {
      const res = await get(path);
      expect(res.status, path).not.toBe(503);
      expect(res.headers.get('location') ?? '', path).not.toContain('/invite-only');
      expect(res.headers.get('location') ?? '', path).not.toContain('/login');
    }
    // The pages are open; what they sell is not.
    expect((await get('/api/iptv/playlists')).status).toBe(401);
    expect((await get('/api/live/status')).status).toBe(401);
  });

  it('serves the invite-only screen, signup and the invites API to everyone', async () => {
    for (const path of ['/invite-only', '/signup', '/api/invites']) {
      expect(openWhileInviteOnly(path)).toBe(true);
      const res = await get(path);
      expect(res.status).not.toBe(307);
      expect(res.status).not.toBe(503);
      expect(res.status).not.toBe(410);
    }
    expect(openWhileInviteOnly('/signupx')).toBe(false);
    expect(openWhileInviteOnly('/api/invitesx')).toBe(false);
  });

  it('serves short invite links to everyone, and only those', async () => {
    expect(openWhileInviteOnly('/i/ABCDE-FGHJK')).toBe(true);
    expect(openWhileInviteOnly('/iptv')).toBe(false);
    expect(openWhileInviteOnly('/invites')).toBe(false);
    const res = await get('/i/ABCDE-FGHJK');
    expect(res.status).not.toBe(401);
    expect(res.headers.get('location') ?? '').not.toContain('/invite-only');
    expect(res.headers.get('location') ?? '').not.toContain('/login');
  });

  it('serves the blog, its posts and its feed to everyone', async () => {
    for (const path of ['/blog', '/blog/cord-cutting-guide-for-beginners', '/blog/rss.xml']) {
      expect(openWhileInviteOnly(path)).toBe(true);
      const res = await get(path);
      expect(res.status).not.toBe(307);
      expect(res.status).not.toBe(401);
      expect(res.status).not.toBe(410);
    }
    // A prefix match on a path segment, not on the string.
    expect(openWhileInviteOnly('/blogger')).toBe(false);
    expect((await get('/blogger')).status).toBe(307);
  });

  it('serves our own music to everyone, and nothing next to it', async () => {
    for (const path of ['/free-music', `/free-music/torrent/${'a'.repeat(40)}.torrent`, '/api/public/free-music']) {
      expect(openWhileInviteOnly(path), path).toBe(true);
      expect([307, 401, 402, 410], path).not.toContain((await get(path)).status);
    }
    for (const path of ['/free-musicx', '/music', '/seeded', '/torrents']) {
      expect([307, 401, 410], path).toContain((await get(path)).status);
    }
  });

  it('serves the hire a seeder page and its card to everyone, and not the form', async () => {
    for (const path of ['/hire-a-seeder', '/hire-a-seeder/card.png']) {
      expect(openWhileInviteOnly(path), path).toBe(true);
      expect([307, 401, 402, 410], path).not.toContain((await get(path)).status);
    }
    expect((await get('/swarm')).status).toBe(307);
  });

  it('serves robots.txt, the sitemap and the legal pages to everyone', async () => {
    for (const path of ['/robots.txt', '/sitemap.xml', '/sitemaps/static.xml', '/terms', '/privacy']) {
      expect(openWhileInviteOnly(path), path).toBe(true);
      const res = await get(path);
      expect(res.status, path).not.toBe(307);
      expect(res.status, path).not.toBe(401);
      expect(res.status, path).not.toBe(410);
    }
    expect(openWhileInviteOnly('/sitemap.xml.bak')).toBe(false);
  });

  it('serves the x402 crawl sales page and its checkout pages to everyone', async () => {
    for (const path of ['/crawl', '/crawl/checkout/return']) {
      expect(openWhileInviteOnly(path)).toBe(true);
      const res = await get(path);
      expect(res.status).not.toBe(307);
      expect(res.status).not.toBe(401);
      expect(res.status).not.toBe(410);
    }
    // A browser gets the HTML sales page, not the invite screen.
    const page = await proxy(new NextRequest('https://bittorrented.com/crawl', { headers: { accept: 'text/html' } }));
    expect(page.headers.get('content-type')).toMatch(/text\/html/);
    expect(openWhileInviteOnly('/crawler')).toBe(false);
    expect((await get('/crawler')).status).toBe(307);
  });

  it('answers the rest of the API with JSON 401s for signed-out callers', async () => {
    for (const path of ['/api/search', '/api/seedbox/add', '/api/iptv/subscription', '/api/public/datasets']) {
      const res = await get(path);
      expect(res.status).toBe(401);
      expect((await res.json()).error).toMatch(/invite only/);
    }
  });

  it('keeps the health check and payment webhooks reachable', () => {
    expect(stillServed('/api/health')).toBe(true);
    expect(stillServed('/api/webhooks/coinpayportal')).toBe(true);
    expect(stillServed('/api/healthz-not-really')).toBe(false);
    // The webhooks API takes btr_ API tokens and does its own auth.
    expect(stillServed('/api/v1/webhooks')).toBe(true);
    expect(stillServed('/api/v1/webhooks/wh_1/test')).toBe(true);
    expect(stillServed('/api/v1/me')).toBe(false);
  });

  it('serves the OpenSwarm hub record and lets the house seeder cron reach its route', async () => {
    // Both callers are machines with no member session: a protocol client reading
    // who this hub is, and a scheduler carrying CRON_SECRET (the route checks it).
    expect(stillServed('/.well-known/openswarm-hub.json')).toBe(true);
    expect((await get('/.well-known/openswarm-hub.json')).status).not.toBe(307);
    expect(stillServed('/api/cron/openswarm-house')).toBe(true);
    expect((await get('/api/cron/openswarm-house')).status).not.toBe(401);
    // Only that one cron path, and nothing of the market itself.
    expect(stillServed('/api/cron/refresh-iptv')).toBe(false);
    expect(stillServed('/api/openswarm/pay2seed/offers')).toBe(false);
    expect((await get('/api/openswarm/pay2seed/offers')).status).toBe(401);
    expect((await get('/swarm')).status).toBe(307);
  });

  it('serves the Profullstack ring descriptor', async () => {
    expect(stillServed('/.well-known/openwebring.json')).toBe(true);
    expect((await get('/.well-known/openwebring.json')).status).not.toBe(307);
  });
});
