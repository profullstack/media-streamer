import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const userId = vi.fn();
const config = vi.fn();
const getAccount = vi.fn();

vi.mock('@/lib/youtube/request-auth', () => ({ getUserIdFromRequest: () => userId() }));
vi.mock('@/lib/hdtilt', () => ({
  hdtiltConfig: () => config(),
  getHdtiltAccount: (id: string) => getAccount(id),
}));

const { GET } = await import('./route');
const req = () => new NextRequest('https://bittorrented.com/api/hdtilt/status');

describe('GET /api/hdtilt/status', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    config.mockReturnValue({ issuer: 'https://hdtilt.com', clientId: 'bittorrented-web', siteUrl: 'https://bittorrented.com' });
    userId.mockResolvedValue('u1');
    getAccount.mockResolvedValue(null);
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('reports enabled:false when hdtilt connect is turned off', async () => {
    config.mockReturnValue(null);
    userId.mockResolvedValue(null);
    const body = await (await GET(req())).json();
    expect(body).toEqual({ enabled: false, connected: false });
  });

  it('does not read the DB for a signed-out visitor', async () => {
    userId.mockResolvedValue(null);
    const body = await (await GET(req())).json();
    expect(body).toEqual({ enabled: true, connected: false });
    expect(getAccount).not.toHaveBeenCalled();
  });

  it('reports a connected account with its timestamps', async () => {
    getAccount.mockResolvedValue({ connectedAt: '2026-12-27T00:00:00Z', lastSyncedAt: '2026-12-27T01:00:00Z' });
    const res = await GET(req());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      enabled: true,
      connected: true,
      connectedAt: '2026-12-27T00:00:00Z',
      lastSyncedAt: '2026-12-27T01:00:00Z',
    });
  });

  // The regression: a stale PostgREST schema cache (or any transient DB error)
  // used to 500 here, which made the /live-tv client hide the Connect control
  // entirely -- "there is no way to connect hdtilt" -- instead of just showing
  // the button. A failed read must degrade to connected:false, still 200.
  it('still answers 200 connected:false when the account read throws', async () => {
    getAccount.mockRejectedValue(
      new Error("Failed to read hdtilt account: Could not find the table 'public.hdtilt_accounts' in the schema cache")
    );
    const res = await GET(req());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ enabled: true, connected: false });
  });
});
