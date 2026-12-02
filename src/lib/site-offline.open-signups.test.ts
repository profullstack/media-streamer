/**
 * The invite-only gate follows the open-signups switch (src/lib/open-signups.ts): signed-out
 * visitors are still sent to the sign-in screen either way, but the wording stops saying
 * "invite only" while signups are open.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const open = vi.fn<() => Promise<boolean>>();
vi.mock('@/lib/open-signups', () => ({ signupsOpen: () => open() }));

const { proxy } = await import('@/proxy');
const { offlineResponse } = await import('./site-offline');
const get = (path: string) => proxy(new NextRequest(`https://bittorrented.com${path}`));

describe('invite-only gate and open signups', () => {
  beforeEach(() => open.mockReset());

  it('says invite only while signups are closed', async () => {
    open.mockResolvedValue(false);
    const res = await get('/api/iptv/playlists');
    expect(res.status).toBe(401);
    expect((await res.json()).error).toMatch(/invite only/);
  });

  it('asks a signed-out caller to sign in or sign up while open, and still lets nothing through', async () => {
    open.mockResolvedValue(true);
    const res = await get('/api/iptv/playlists');
    expect(res.status).toBe(401);
    const { error } = await res.json();
    expect(error).not.toMatch(/invite/);
    expect(error).toMatch(/\/signup/);
    // Pages still go to the sign-in screen (which reads /api/public/signups).
    const page = await get('/dht');
    expect(page.status).toBe(307);
    expect(page.headers.get('location')).toBe('https://bittorrented.com/invite-only');
  });

  it('defaults to closed', async () => {
    const res = offlineResponse('/api/x', 'https://bittorrented.com/api/x');
    expect((await res.json()).error).toMatch(/invite only/);
  });
});
