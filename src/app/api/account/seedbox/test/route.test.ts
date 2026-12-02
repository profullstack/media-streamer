import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth', () => ({ getCurrentUser: vi.fn(async () => ({ id: 'user-1' })) }));
vi.mock('@/lib/seedbox', async () => {
  const { VaultLockedError } = await import('@/lib/vault/errors');
  return { loadSeedboxForRequest: vi.fn(async () => { throw new VaultLockedError(); }) };
});

import { GET } from './route';

/**
 * 2026-12-02: the box's token and SSH key are sealed in the member's key vault.
 * With the vault locked, Test threw an unhandled VaultLockedError (a 500), and the
 * page read it as "the box did not answer" / a lost connection. It must be a 423
 * that says to unlock the vault.
 */
describe('seedbox test route', () => {
  it('answers a locked key vault with 423 and the unlock message, not a 500', async () => {
    const res = await GET(new Request('https://bittorrented.com/api/account/seedbox/test') as never);
    expect(res.status).toBe(423);
    const body = (await res.json()) as { error: string; locked: boolean };
    expect(body.locked).toBe(true);
    expect(body.error).toMatch(/key vault/i);
  });
});
