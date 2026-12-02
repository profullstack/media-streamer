import { describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const open = vi.fn<() => Promise<boolean>>();
vi.mock('@/lib/open-signups', () => ({ signupsOpen: () => open() }));

const { GET } = await import('./route');
const { proxy } = await import('@/proxy');

describe('/api/public/signups', () => {
  it('reports the switch', async () => {
    open.mockResolvedValue(true);
    expect(await (await GET()).json()).toEqual({ open: true });
    open.mockResolvedValue(false);
    expect(await (await GET()).json()).toEqual({ open: false });
  });

  it('reaches a signed-out visitor through every gate', async () => {
    const res = await proxy(new NextRequest('https://bittorrented.com/api/public/signups'));
    expect(res.status).not.toBe(401);
    expect(res.status).not.toBe(307);
    expect(res.status).not.toBe(410);
  });
});
