import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const houseTick = vi.hoisted(() => vi.fn());
vi.mock('@/lib/openswarm/house', () => ({ houseTick }));

import { POST } from './route';

function call(authorization?: string): Promise<Response> {
  return POST(
    new NextRequest('https://bittorrented.com/api/cron/openswarm-house', {
      method: 'POST',
      headers: authorization ? { authorization } : {},
    })
  );
}

describe('POST /api/cron/openswarm-house', () => {
  beforeEach(() => {
    houseTick.mockReset();
    houseTick.mockResolvedValue({ ran: true, honoured: 1, leasesTaken: 1, errors: [] });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('is closed, not open, when CRON_SECRET is not set', async () => {
    vi.stubEnv('CRON_SECRET', '');
    const res = await call('Bearer anything');
    expect(res.status).toBe(503);
    expect(houseTick).not.toHaveBeenCalled();
  });

  it('refuses a missing or wrong secret', async () => {
    vi.stubEnv('CRON_SECRET', 'the-cron-secret');
    for (const header of [undefined, 'Bearer wrong', 'the-cron-secret', 'Bearer the-cron-secret-and-more']) {
      expect((await call(header)).status).toBe(401);
    }
    expect(houseTick).not.toHaveBeenCalled();
  });

  it('runs one pass and answers what it did', async () => {
    vi.stubEnv('CRON_SECRET', 'the-cron-secret');
    const res = await call('Bearer the-cron-secret');
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, ran: true, honoured: 1, leasesTaken: 1 });
    expect(houseTick).toHaveBeenCalledTimes(1);
  });

  it('answers quietly when the house has no key yet', async () => {
    vi.stubEnv('CRON_SECRET', 'the-cron-secret');
    houseTick.mockResolvedValue({ ran: false, reason: 'OPENSWARM_HOUSE_SEEDER_KEY is not set' });
    const res = await call('Bearer the-cron-secret');
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, ran: false, reason: 'OPENSWARM_HOUSE_SEEDER_KEY is not set' });
  });

  it('answers 500 without the reason when a pass throws', async () => {
    vi.stubEnv('CRON_SECRET', 'the-cron-secret');
    houseTick.mockRejectedValue(new Error('database password is hunter2'));
    const res = await call('Bearer the-cron-secret');
    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toContain('hunter2');
  });
});
