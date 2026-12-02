import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const user = vi.fn();
const admin = vi.fn();
const read = vi.fn();
const write = vi.fn();

vi.mock('@/lib/auth', () => ({ getAuthenticatedUser: () => user() }));
vi.mock('@/lib/admin', () => ({ checkUserAdmin: () => admin() }));
vi.mock('@/lib/supabase', () => ({ getServerClient: () => ({}) }));
vi.mock('@/lib/open-signups', () => ({
  readOpenSignups: () => read(),
  writeOpenSignups: (_c: unknown, open: boolean, by: string) => write(open, by),
}));

const { GET, POST } = await import('./route');
const req = (method: string, body?: unknown) =>
  new NextRequest('https://bittorrented.com/api/admin/signups', {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  });

describe('/api/admin/signups', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    user.mockResolvedValue({ id: 'admin1', email: 'a@b.c' });
    admin.mockResolvedValue({ isAdmin: true });
    read.mockResolvedValue({ open: false, updatedAt: null, updatedBy: null });
    write.mockImplementation(async (open: boolean, by: string) => ({ open, updatedAt: '2026-12-02T00:00:00Z', updatedBy: by }));
  });

  it('refuses a signed-out caller with 401', async () => {
    user.mockResolvedValue(null);
    expect((await GET(req('GET'))).status).toBe(401);
    expect((await POST(req('POST', { open: true }))).status).toBe(401);
    expect(write).not.toHaveBeenCalled();
  });

  it('refuses a member who is not an admin with 403', async () => {
    admin.mockResolvedValue({ isAdmin: false });
    expect((await GET(req('GET'))).status).toBe(403);
    expect((await POST(req('POST', { open: true }))).status).toBe(403);
    expect(write).not.toHaveBeenCalled();
  });

  it('shows an admin the current state', async () => {
    const res = await GET(req('GET'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ open: false, updatedAt: null, updatedBy: null });
  });

  it('flips it for an admin, recording who', async () => {
    const res = await POST(req('POST', { open: true }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ open: true, updatedBy: 'admin1' });
    expect(write).toHaveBeenCalledWith(true, 'admin1');
  });

  it('takes only a boolean', async () => {
    for (const body of [{}, { open: 'true' }, { open: 1 }]) {
      expect((await POST(req('POST', body))).status).toBe(400);
    }
    expect(write).not.toHaveBeenCalled();
  });
});
