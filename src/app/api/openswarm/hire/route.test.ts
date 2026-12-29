/**
 * The form's route: who may post, what a locked vault answers, and that asking
 * the price never needs the vault or commits anything.
 */
import { randomBytes } from 'node:crypto';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  db: null as unknown,
  user: null as { id: string } | null,
  hasVault: true,
  known: null as { infohash: string; name: string | null; sizeBytes: number; fileCount: number | null; source: string } | null,
}));
vi.mock('@/lib/supabase', () => ({ createServerClient: () => state.db }));
vi.mock('@/lib/auth', () => ({ getCurrentUser: async () => state.user }));
// What the site knows about a pasted hash. Nothing, unless a test sets it: the real
// lookup reads the index, the crawl table and our seedboxes.
vi.mock('@/lib/seedbox/torrent-lookup', () => ({ lookupTorrent: async () => state.known }));
vi.mock('@/lib/vault/repository', () => ({ getVaultSeal: async () => (state.hasVault ? { v: 2 } : null) }));
vi.mock('@/lib/coinpayportal/client', () => ({
  getCoinPayPortalClient: () => ({
    createPayment: async () => ({ payment: { id: 'pay-1' }, paymentUrl: 'https://coinpayportal.com/pay/pay-1' }),
  }),
}));

import { MemoryDb } from '@/lib/openswarm/testing/memory-db';
import { resetUnlockStoreForTests, unlockStore } from '@/lib/vault/unlock';
import { generatePrivateKey, publicKeyOf } from '@/lib/openswarm/signing';
import { POST as CHECKOUT } from '../pay2seed/offers/[id]/checkout/route';
import { POST as OFFERS } from '../pay2seed/offers/route';
import { POST as PARTIES } from '../pay2seed/parties/route';
import { GET, POST } from './route';

const ALICE = '11111111-1111-4111-8111-111111111111';
const BOB = '22222222-2222-4222-8222-222222222222';
const body = {
  magnet: `magnet:?xt=urn:btih:${'a'.repeat(40)}`,
  sizeBytes: 2 * 1024 ** 3,
  description: 'A public dataset',
  basis: 'open-license',
  license: 'CC-BY-4.0',
  days: 30,
};

const post = (payload: unknown) =>
  POST(new NextRequest('https://bittorrented.com/api/openswarm/hire', { method: 'POST', body: JSON.stringify(payload) }));
const checkout = (offerId: string) =>
  CHECKOUT(new NextRequest(`https://bittorrented.com/api/openswarm/pay2seed/offers/${offerId}/checkout`, { method: 'POST', body: '{}' }), {
    params: Promise.resolve({ id: encodeURIComponent(offerId) }),
  });

let db: MemoryDb;

beforeEach(() => {
  db = new MemoryDb();
  state.db = db;
  state.user = { id: ALICE };
  state.known = null;
  state.hasVault = true;
  vi.stubEnv('NEXT_PUBLIC_APP_URL', '');
});

afterEach(() => {
  resetUnlockStoreForTests();
  vi.unstubAllEnvs();
});

describe('/api/openswarm/hire', () => {
  it('needs a signed-in member', async () => {
    state.user = null;
    expect((await GET()).status).toBe(401);
    expect((await post({ ...body, quoteOnly: true })).status).toBe(401);
    expect((await checkout('sha256:x')).status).toBe(401);
  });

  it('quotes without a vault and without storing anything', async () => {
    const res = await post({ ...body, quoteOnly: true });
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.quote).toMatchObject({ totalUsd: '1.010000', chargeUsd: 1.01, house: { takes: true } });
    expect(json.consent).toContain('I accept takedown');
    expect(db.tables.size).toBe(0);
  });

  it('quotes a bare infohash from the size on record, with no size sent', async () => {
    const hash = '7abd242bcc039e5fdb4d042d664bd35acf980820';
    state.known = { infohash: hash, name: 'Some Album (2025)', sizeBytes: 3 * 1024 ** 3, fileCount: 11, source: 'index' };
    const res = await post({ magnet: hash, description: 'An openly licensed album', basis: 'open-license', license: 'CC-BY-4.0', days: 30, quoteOnly: true });
    expect(res.status).toBe(200);
    expect((await res.json()).quote).toMatchObject({ infohash: hash, name: 'Some Album (2025)', sizeBytes: 3 * 1024 ** 3, sizeFrom: 'index' });
  });

  it('asks for the size of a hash nobody has on record', async () => {
    const res = await post({ magnet: '7abd242bcc039e5fdb4d042d664bd35acf980820', description: 'An openly licensed album', basis: 'open-license', license: 'CC-BY-4.0', days: 30, quoteOnly: true });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/could not find how big this torrent is/);
  });

  it('answers 423 with the locked-vault message, and stores nothing', async () => {
    const res = await post({ ...body, consent: true });
    expect(res.status).toBe(423);
    expect(await res.json()).toEqual({
      error: 'Your key vault is locked: unlock it in Settings > Key vault to resume.',
      code: 'vault_locked',
      locked: true,
    });
    expect(db.rows('openswarm_attestations')).toHaveLength(0);
    expect(db.rows('openswarm_account_keys')).toHaveLength(0);
  });

  it('tells a member with no vault to set one up, also as a 423', async () => {
    state.hasVault = false;
    const res = await post({ ...body, consent: true });
    expect(res.status).toBe(423);
    expect(await res.json()).toMatchObject({ code: 'vault_missing', locked: true });
  });

  it('answers a refusal as a sentence with the hub status', async () => {
    unlockStore().unlock(ALICE, randomBytes(32), 3600);
    const res = await post({ ...body, visibility: 'private', consent: true });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain('file key');
  });

  it('posts, lists the request as unpaid, and lets only its owner pay for it', async () => {
    unlockStore().unlock(ALICE, randomBytes(32), 3600);
    const res = await post({ ...body, consent: true });
    expect(res.status).toBe(201);
    const posted = await res.json();
    expect(posted.paymentUrl).toBe('https://coinpayportal.com/pay/pay-1');

    const mine = await (await GET()).json();
    expect(mine.requests).toMatchObject([{ offerId: posted.offerId, state: 'unpaid', chargeUsd: 1.01 }]);
    expect(mine.claimHours).toBe(24);
    expect(mine.bases.map((choice: { basis: string; postable: boolean; houseTakes: boolean }) => [choice.basis, choice.postable, choice.houseTakes])).toEqual([
      ['own', true, false],
      ['licensed', true, false],
      ['open-license', true, true],
      ['public-domain', true, true],
      ['personal', false, false],
    ]);

    // Paying needs no vault: lock it and the owner can still open a payment page.
    unlockStore().lock(ALICE);
    const paid = await checkout(posted.offerId);
    expect(paid.status).toBe(200);
    expect(await paid.json()).toMatchObject({ offerId: posted.offerId, amountUsd: 1.01 });

    // Somebody else's offer answers exactly like a missing one, key or no key.
    state.user = { id: BOB };
    expect((await checkout(posted.offerId)).status).toBe(404);
    unlockStore().unlock(BOB, randomBytes(32), 3600);
    await post({ ...body, magnet: `magnet:?xt=urn:btih:${'b'.repeat(40)}`, consent: true });
    const theirs = await checkout(posted.offerId);
    expect(theirs.status).toBe(404);
    expect(await theirs.json()).toEqual({ error: 'no such offer' });
  });
});

/*
 * The wire routes for parties and offers take no signature. Now that paid
 * members can reach them, they must not be a way to change a key the site
 * itself holds, or to put an offer in another member's name.
 */
describe('keys the hub manages, on the unsigned wire routes', () => {
  const parties = (payload: unknown) =>
    PARTIES(new NextRequest('https://bittorrented.com/api/openswarm/pay2seed/parties', { method: 'POST', body: JSON.stringify(payload) }));
  const offers = (payload: unknown) =>
    OFFERS(new NextRequest('https://bittorrented.com/api/openswarm/pay2seed/offers', { method: 'POST', body: JSON.stringify(payload) }));

  it("will not rewrite the house seeder's party, or a member's", async () => {
    const housePrivate = generatePrivateKey();
    vi.stubEnv('OPENSWARM_HOUSE_SEEDER_KEY', housePrivate);
    const takeover = { kind: 'human', payoutAddress: '0xattacker', payoutNetwork: 'eip155:8453' };
    const house = await parties({ key: publicKeyOf(housePrivate), ...takeover });
    expect(house.status).toBe(403);
    expect(JSON.stringify(await house.json())).not.toContain(housePrivate);

    unlockStore().unlock(ALICE, randomBytes(32), 3600);
    await post({ ...body, consent: true });
    const alice = String(db.rows('openswarm_account_keys')[0].public_key);
    expect((await parties({ key: alice, kind: 'bit' })).status).toBe(403);
    expect(db.rows('openswarm_parties').find((party) => party.key === alice)).toMatchObject({ kind: 'human', payout_address: null });
  });

  it("still registers a stranger's key, and does not let the body tie it to an account", async () => {
    const stranger = publicKeyOf(generatePrivateKey());
    const res = await parties({ key: stranger, payoutAddress: '0xabc', payoutNetwork: 'eip155:8453', accountId: ALICE });
    expect(res.status).toBe(201);
    expect(db.rows('openswarm_parties')[0]).toMatchObject({ key: stranger, payout_address: '0xabc', account_id: null });
  });

  it("lets only the member's own session post a raw offer for their key", async () => {
    unlockStore().unlock(ALICE, randomBytes(32), 3600);
    const posted = await (await post({ ...body, consent: true })).json();
    const alice = String(db.rows('openswarm_account_keys')[0].public_key);
    const draft = { requester: alice, attestation: posted.attestationId, sizeBytes: 1024 ** 3, days: 365, priceUsdPerGibMonth: '9999.000000' };

    state.user = { id: BOB };
    const theirs = await offers(draft);
    expect(theirs.status).toBe(403);
    expect(db.rows('openswarm_offers')).toHaveLength(1);

    state.user = { id: ALICE };
    expect((await offers(draft)).status).toBe(201);
  });
});
