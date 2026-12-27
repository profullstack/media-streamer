/**
 * The invite-only wall (proxy.ts block 0a) must honor the open-signups toggle.
 *
 * With SITE_OFFLINE = true and the visitor signed out:
 * - signups closed -> walled to /invite-only (unchanged).
 * - signups open    -> NOT walled; falls through to the normal members gate.
 *
 * Legal mode is off here so the fall-through lands deterministically on the
 * members gate (/login) rather than legal mode's /features; the point is only
 * that an open toggle stands the invite wall down. proxy.test.ts covers the
 * site-up gate (SITE_OFFLINE = false); this file is the offline/invite case.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const mockSignupsOpen = vi.fn<() => Promise<boolean>>();

vi.mock('@/lib/site-offline', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/site-offline')>()),
  SITE_OFFLINE: true,
}));
vi.mock('@/lib/legal-mode', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/legal-mode')>()),
  LEGAL_MODE: false,
}));
vi.mock('@/lib/open-signups', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/open-signups')>()),
  signupsOpen: () => mockSignupsOpen(),
}));

import { proxy as middleware } from './proxy';

function visit(pathname: string) {
  const url = new URL(`http://localhost${pathname}`);
  return middleware(
    new NextRequest(url, {
      headers: {
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        'sec-fetch-mode': 'navigate',
        'x-forwarded-for': `${Math.random().toString(36).slice(2)}.1.1.1`,
      },
    })
  );
}

const destOf = (res: Response | undefined) => new URL(res!.headers.get('location')!).pathname;

describe('invite-only wall honors the open-signups toggle', () => {
  beforeEach(() => vi.clearAllMocks());

  it('walls a signed-out visitor to /invite-only when signups are closed', async () => {
    mockSignupsOpen.mockResolvedValue(false);
    const res = await visit('/');
    expect(res!.status).toBe(307);
    expect(destOf(res)).toBe('/invite-only');
  });

  it('does NOT wall to /invite-only when signups are open', async () => {
    mockSignupsOpen.mockResolvedValue(true);
    const res = await visit('/');
    expect(res!.status).toBe(307);
    // Falls through to the members gate (/login), not the invite wall.
    expect(destOf(res)).not.toBe('/invite-only');
    expect(destOf(res)).toBe('/login');
  });

  it('never walls the public /signup path, open or closed', async () => {
    for (const open of [false, true]) {
      mockSignupsOpen.mockResolvedValue(open);
      const res = await visit('/signup');
      const loc = res!.headers.get('location');
      if (loc) expect(new URL(loc).pathname).not.toBe('/invite-only');
    }
  });
});
