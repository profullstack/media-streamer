/**
 * The invite-only gate follows the open-signups switch (src/lib/open-signups.ts).
 *
 * Closed: signed-out visitors are walled -- a page to /invite-only, an API call to a 401
 * that says "invite only". Open: the invite requirement is lifted, so a PAGE is no longer
 * walled (it falls through to the public surface -- under legal mode `/` lands on /features);
 * an API call still gets a 401, reworded to point at /signup, since it has nothing to fall
 * through to.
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

  it('asks a signed-out API caller to sign in or sign up while open, and still lets nothing through', async () => {
    open.mockResolvedValue(true);
    const res = await get('/api/iptv/playlists');
    expect(res.status).toBe(401);
    const { error } = await res.json();
    expect(error).not.toMatch(/invite/);
    expect(error).toMatch(/\/signup/);
  });

  it('stops walling pages to /invite-only while open (honors the toggle)', async () => {
    open.mockResolvedValue(true);
    // The invite wall stands down for a page: it falls through to the public surface.
    // Under legal mode the homepage lands on /features, never the invite screen.
    const page = await get('/');
    expect(page.status).toBe(307);
    expect(page.headers.get('location')).toBe('https://bittorrented.com/features');
    expect(page.headers.get('location')).not.toContain('/invite-only');
  });

  it('defaults to closed', async () => {
    const res = offlineResponse('/api/x', 'https://bittorrented.com/api/x');
    expect((await res.json()).error).toMatch(/invite only/);
  });
});
