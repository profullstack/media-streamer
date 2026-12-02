import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readOpenSignups, resetOpenSignupsCache, signupsOpen, writeOpenSignups } from './open-signups';

vi.mock('@/lib/supabase', () => ({
  getServerClient: () => {
    throw new Error('no database in tests');
  },
}));

function client(result: { data?: unknown; error?: { message: string } | null }) {
  const maybeSingle = vi.fn(async () => ({ data: result.data ?? null, error: result.error ?? null }));
  const upsert = vi.fn(async () => ({ error: result.error ?? null }));
  const from = vi.fn(() => ({ select: () => ({ eq: () => ({ maybeSingle }) }), upsert }));
  return { from, upsert, maybeSingle } as any;
}

describe('open signups setting', () => {
  beforeEach(() => resetOpenSignupsCache());

  it('is open only for JSON true', async () => {
    expect((await readOpenSignups(client({ data: { value: true, updated_at: null, updated_by: null } }))).open).toBe(true);
    expect((await readOpenSignups(client({ data: { value: 'true', updated_at: null, updated_by: null } }))).open).toBe(false);
    expect((await readOpenSignups(client({ data: { value: false } }))).open).toBe(false);
    expect((await readOpenSignups(client({ data: null }))).open).toBe(false);
  });

  it('fails closed', async () => {
    expect(await signupsOpen(client({ error: { message: 'boom' } }))).toBe(false);
    resetOpenSignupsCache();
    // No database at all.
    expect(await signupsOpen()).toBe(false);
  });

  it('caches one answer', async () => {
    const c = client({ data: { value: true } });
    expect(await signupsOpen(c)).toBe(true);
    expect(await signupsOpen(client({ data: { value: false } }))).toBe(true);
    expect(c.maybeSingle).toHaveBeenCalledTimes(1);
  });

  it('writes who changed it, and the new value shows at once', async () => {
    expect(await signupsOpen(client({ data: { value: false } }))).toBe(false);
    const c = client({});
    const state = await writeOpenSignups(c, true, 'admin-1');
    expect(state).toMatchObject({ open: true, updatedBy: 'admin-1' });
    expect(c.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ key: 'open_signups', value: true, updated_by: 'admin-1' }),
      { onConflict: 'key' }
    );
    expect(await signupsOpen()).toBe(true);
  });
});
