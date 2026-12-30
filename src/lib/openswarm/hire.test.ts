/**
 * Hiring a seeder from the site: the request, the member's key, the payment.
 *
 * The hub's real functions run against the in-memory database, the vault is
 * the real one with a test data key, and CoinPay is a function that hands back
 * a payment id. Nothing is paid, signed with a real member's key, or sent.
 */
import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ db: null as unknown }));
vi.mock('@/lib/supabase', () => ({ createServerClient: () => state.db }));
vi.mock('@/lib/coinpayportal/client', () => ({ getCoinPayPortalClient: () => ({}) }));

import { VaultLockedError, isSealedValue } from '@/lib/vault';
import { resetUnlockStoreForTests, unlockStore } from '@/lib/vault/unlock';
import { requesterKeyFor, requesterPublicKey } from './account-key';
import { MIN_HIRE_BYTES, OFFER_PAYMENT_TYPE, chargeUsd, checkoutOffer, consentText, handleOfferWebhook, listMyRequests, postHire, quoteHire, readHireRequest, requestState, knownTorrentFor } from './hire';
import { hirePriceFor } from './house/policy';
import { recordId, verifiedBy, type SignedRecord } from './records';
import * as hub from './service';
import { generatePrivateKey, isPrivateKey, publicKeyOf, signRecord } from './signing';
import { MemoryDb } from './testing/memory-db';

const ALICE = '11111111-1111-4111-8111-111111111111';
const BOB = '22222222-2222-4222-8222-222222222222';
const HASH = 'a'.repeat(40);
const GIB = 1024 ** 3;
const HOUR = 3_600_000;
const T0 = Date.parse('2026-12-29T00:00:00.000Z');

/* A minimal bencoder, so a .torrent fixture reads as structure. */
const bstr = (s: string): string => `${Buffer.byteLength(s)}:${s}`;
const TORRENT = Buffer.from(
  `d8:announce${bstr('udp://tracker.test:1337/announce')}4:infod5:filesld6:lengthi700000000e4:pathl${bstr('a.bin')}eed6:lengthi300000000e4:pathl${bstr('b.bin')}eee4:name${bstr('dataset')}12:piece lengthi16384eee`,
  'utf8'
);

const base = {
  magnet: `magnet:?xt=urn:btih:${HASH}&dn=dataset&tr=udp%3A%2F%2Ftracker.test%3A1337&tr=javascript%3Aalert(1)`,
  sizeBytes: 2 * GIB,
  description: '  A public   dataset ',
  basis: 'open-license',
  license: 'CC-BY-4.0',
  days: 30,
};

/** `own` is a claim only the requester can know to be true, so it still waits out the window. */
const owned = { ...base, basis: 'own', license: undefined };
/** A house told to take `own` too, so a request on that basis can be posted from the form. */
const takesOwn = (name: string): string | undefined => (name === 'OPENSWARM_HOUSE_BASES' ? 'own,open-license,public-domain' : undefined);

let db: MemoryDb;
let payments: { id: string; amount: number; metadata?: Record<string, string>; redirectUrl?: string; webhookUrl?: string }[];
const env = (): undefined => undefined;

function deps() {
  return {
    env,
    // Nothing on record unless a test says so: the real lookup reads the index and our seedboxes.
    lookup: async () => null,
    createPayment: async (params: { amount: number; metadata?: Record<string, string>; redirectUrl?: string; webhookUrl?: string }) => {
      const id = `pay-${payments.length + 1}`;
      payments.push({ id, ...params });
      return { payment: { id }, paymentUrl: `https://coinpayportal.com/pay/${id}` };
    },
  };
}

const unlock = (account: string): void => {
  unlockStore().unlock(account, randomBytes(32), 3600);
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  // The public origin comes from config; unset, it is the production one.
  vi.stubEnv('NEXT_PUBLIC_APP_URL', '');
  // Refused payments are logged for a person to look at; keep them out of the test output.
  vi.spyOn(console, 'error').mockImplementation(() => {});
  db = new MemoryDb();
  state.db = db;
  payments = [];
});

afterEach(() => {
  resetUnlockStoreForTests();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe('reading a request', () => {
  it('takes a bare infohash and builds the magnet, with trackers a seeder can find the swarm on', () => {
    const read = readHireRequest({ ...base, magnet: `  ${HASH.toUpperCase()} ` });
    expect(read).toMatchObject({ infohash: HASH, sizeBytes: 2 * GIB, sizeFrom: 'declared', name: null });
    expect(read.trackers.length).toBeGreaterThan(0);
    expect(read.trackers.every((tracker) => /^(udp|https?):\/\//.test(tracker))).toBe(true);
  });

  it('uses what is on record for that torrent, and ignores a record for another one', () => {
    const known = { infohash: HASH, name: 'On record', sizeBytes: 7 * GIB };
    expect(readHireRequest({ ...base, magnet: HASH, sizeBytes: undefined }, known)).toMatchObject({ sizeBytes: 7 * GIB, sizeFrom: 'index', name: 'On record' });
    // The magnet's own name wins over the record's.
    expect(readHireRequest(base, known)).toMatchObject({ sizeBytes: 7 * GIB, sizeFrom: 'index', name: 'dataset' });
    expect(readHireRequest(base, { ...known, infohash: 'b'.repeat(40) })).toMatchObject({ sizeBytes: 2 * GIB, sizeFrom: 'declared' });
    expect(() => readHireRequest({ ...base, magnet: HASH, sizeBytes: undefined })).toThrow(/could not find how big this torrent is/);
  });

  it('looks a torrent up by magnet or hash, and never for an uploaded .torrent', async () => {
    const asked: string[] = [];
    const lookup = async (infohash: string) => {
      asked.push(infohash);
      return { infohash, name: null, sizeBytes: 9 };
    };
    expect(await knownTorrentFor({ magnet: HASH }, lookup)).toMatchObject({ infohash: HASH, sizeBytes: 9 });
    expect(await knownTorrentFor({ magnet: base.magnet }, lookup)).toMatchObject({ infohash: HASH });
    expect(await knownTorrentFor({ torrent: 'ZGF0YQ==', magnet: HASH }, lookup)).toBeNull();
    expect(await knownTorrentFor({ magnet: 'nonsense' }, lookup)).toBeNull();
    expect(asked).toEqual([HASH, HASH]);
    // A lookup that fails is the same as nothing on record.
    expect(
      await knownTorrentFor({ magnet: HASH }, async () => {
        throw new Error('down');
      })
    ).toBeNull();
  });

  it('takes the exact size and infohash from a .torrent', () => {
    const request = readHireRequest({ ...base, magnet: undefined, sizeBytes: 1, torrent: TORRENT.toString('base64') });
    // The size in the file wins over anything typed beside it.
    expect(request).toMatchObject({ sizeBytes: 1_000_000_000, sizeFrom: 'torrent', name: 'dataset' });
    expect(request.infohash).toMatch(/^[0-9a-f]{40}$/);
    expect(request.trackers).toEqual(['udp://tracker.test:1337/announce']);
  });

  it('takes a magnet with the size the member gives, and only real tracker addresses', () => {
    const request = readHireRequest(base);
    expect(request).toMatchObject({ infohash: HASH, sizeBytes: 2 * GIB, sizeFrom: 'declared', description: 'A public dataset' });
    expect(request.trackers).toEqual(['udp://tracker.test:1337']);
  });

  it('refuses what the hub would refuse, in a sentence', () => {
    expect(() => readHireRequest({ ...base, sizeBytes: undefined })).toThrow(/give its size/);
    expect(() => readHireRequest({ ...base, sizeBytes: MIN_HIRE_BYTES - 1 })).toThrow(/1 MiB/);
    expect(() => readHireRequest({ ...base, license: '' })).toThrow(/names its licence/);
    expect(() => readHireRequest({ ...base, license: 'not a licence!' })).toThrow(/SPDX/);
    expect(() => readHireRequest({ ...base, days: 0 })).toThrow(/1 to 365/);
    expect(() => readHireRequest({ ...base, days: 366 })).toThrow(/1 to 365/);
    expect(() => readHireRequest({ ...base, description: '' })).toThrow(/what this is/);
    expect(() => readHireRequest({ ...base, basis: 'because' })).toThrow(/Choose a basis/);
    expect(() => readHireRequest({ ...base, magnet: 'not a magnet' })).toThrow(/\.torrent, or paste a magnet link or an infohash/);
    expect(() => readHireRequest({ ...base, torrent: Buffer.from('not bencode').toString('base64') })).toThrow(/could not be read/);
  });

  it('says why a private swarm or a personal backup cannot be posted from a form', () => {
    expect(() => readHireRequest({ ...base, visibility: 'private' })).toThrow(/file key/);
    expect(() => readHireRequest({ ...base, basis: 'personal' })).toThrow(/private swarm/);
  });
});

describe('the quote', () => {
  it('is the hub arithmetic at the house rate, charged in whole cents rounded up', () => {
    // 500 GiB for 90 days at $0.008: 0.008 x 500 x 3 = $12 to the seeder, $3 to the hub.
    const quote = quoteHire(readHireRequest({ ...base, sizeBytes: 500 * GIB, days: 90 }), env);
    expect(quote).toMatchObject({
      priceUsdPerGibMonth: '0.008000',
      priceRaised: false,
      budgetUsd: '12.000000',
      feeUsd: '3.000000',
      totalUsd: '15.000000',
      chargeUsd: 15,
      // An open licence does not depend on who is asking: no claim window.
      claimHours: 0,
    });
    expect(quoteHire(readHireRequest({ ...base, basis: 'public-domain' }), env).claimHours).toBe(0);
    // The requester's own word for it still waits a day.
    expect(quoteHire(readHireRequest(owned), takesOwn).claimHours).toBe(24);
  });

  it('raises the rate, not the fee, when a small request would not reach a dollar', () => {
    const quote = quoteHire(readHireRequest(base), env);
    expect(quote).toMatchObject({ priceUsdPerGibMonth: '0.400000', priceRaised: true, budgetUsd: '0.800000', feeUsd: '0.200000', totalUsd: '1.000000', chargeUsd: 1 });
    // The seeder can earn all of what is escrowed: nothing is skimmed to make the minimum.
    expect(hirePriceFor({ sizeBytes: MIN_HIRE_BYTES, days: 1 }, env).priceUsdPerGibMonth).toBe('24576.000000');
  });

  it('is $1 a month per torrent at any size up to 100 GB, and never a cent more', () => {
    const charge = (sizeBytes: number, days: number): number => quoteHire(readHireRequest({ ...base, sizeBytes, days }), env).chargeUsd;
    for (const bytes of [MIN_HIRE_BYTES, 123_456_789, 7 * GIB + 1, 33 * GIB, 99_999_999_999, 100 * GIB]) {
      expect(charge(bytes, 30)).toBe(1);
      expect(charge(bytes, 1)).toBe(1);
      expect(charge(bytes, 90)).toBe(3);
    }
    expect(charge(200 * GIB, 30)).toBe(2);
  });

  it('says before any money moves whether our seedboxes would take it', () => {
    expect(quoteHire(readHireRequest(base), env).house).toEqual({ takes: true, reason: null });
    expect(quoteHire(readHireRequest({ ...base, basis: 'own' }), env).house).toEqual({
      takes: false,
      reason: 'Our seedboxes only take requests under an open licence or in the public domain.',
    });
    // 500 by default, said in the units the form shows the size in.
    expect(quoteHire(readHireRequest({ ...base, sizeBytes: 104 * GIB }), env).house).toEqual({ takes: true, reason: null });
    expect(quoteHire(readHireRequest({ ...base, sizeBytes: 500 * GIB }), env).house.takes).toBe(true);
    expect(quoteHire(readHireRequest({ ...base, sizeBytes: 501 * GIB }), env).house.reason).toBe('Our seedboxes take requests up to 500 GB.');
  });

  it('never charges less than the total', () => {
    expect(chargeUsd('1.000000')).toBe(1);
    expect(chargeUsd('1.000001')).toBe(1.01);
    expect(chargeUsd('13.013850')).toBe(13.02);
  });
});

describe("the member's requester key", () => {
  it('is refused with a 423 while the vault is locked, and nothing is stored or registered', async () => {
    await expect(postHire(ALICE, { ...base, consent: true }, deps())).rejects.toBeInstanceOf(VaultLockedError);
    await expect(requesterKeyFor(ALICE)).rejects.toMatchObject({ status: 423, code: 'vault_locked' });
    expect(db.rows('openswarm_account_keys')).toHaveLength(0);
    expect(db.rows('openswarm_attestations')).toHaveLength(0);
    expect(db.rows('openswarm_offers')).toHaveLength(0);
    expect(payments).toHaveLength(0);
  });

  it('is made once, sealed in the vault, with only the public half in clear', async () => {
    unlock(ALICE);
    const key = await requesterKeyFor(ALICE);
    const [row] = db.rows('openswarm_account_keys');
    expect(row.public_key).toBe(key.publicKey);
    expect(key.publicKey).toMatch(/^ed25519:[0-9a-f]{64}$/);
    expect(isSealedValue(row.private_key_sealed as string)).toBe(true);
    // No 64-hex seed anywhere in the row: the private half exists only inside the seal.
    expect(Object.values(row).some((value) => isPrivateKey(value))).toBe(false);

    // The same key every time, and it really signs as that key.
    const again = await requesterKeyFor(ALICE);
    expect(again.publicKey).toBe(key.publicKey);
    expect(db.rows('openswarm_account_keys')).toHaveLength(1);
    const record = { openswarm: '0.1', type: 'pay2seed.attestation', createdAt: new Date().toISOString(), basis: 'own' };
    expect(verifiedBy({ ...record, sigs: [again.sign(record)] } as SignedRecord, key.publicKey)).toBe(true);

    // The hub knows it as a person's key, tied to the account.
    expect(db.rows('openswarm_parties')[0]).toMatchObject({ key: key.publicKey, kind: 'human', account_id: ALICE });
  });

  it('cannot be opened once the vault is locked again, and the public half still reads', async () => {
    unlock(ALICE);
    const key = await requesterKeyFor(ALICE);
    unlockStore().lock(ALICE);
    await expect(requesterKeyFor(ALICE)).rejects.toBeInstanceOf(VaultLockedError);
    expect(await requesterPublicKey(ALICE)).toBe(key.publicKey);
  });

  it('is never read from anything but a vault seal', async () => {
    // A value in the old server-key format, or plaintext, must not be usable as a signing key.
    const plain = generatePrivateKey();
    db.rows('openswarm_account_keys').push({ account_id: ALICE, public_key: publicKeyOf(plain), private_key_sealed: plain });
    unlock(ALICE);
    await expect(requesterKeyFor(ALICE)).rejects.toThrow('not a vault seal');
  });

  it("does not open under another member's vault", async () => {
    unlock(ALICE);
    await requesterKeyFor(ALICE);
    // The same sealed bytes filed under Bob: the seal is bound to its owner.
    const [row] = db.rows('openswarm_account_keys');
    db.rows('openswarm_account_keys').push({ ...row, account_id: BOB });
    unlock(BOB);
    await expect(requesterKeyFor(BOB)).rejects.toThrow();
  });
});

describe('posting a request', () => {
  it('needs the consent box', async () => {
    unlock(ALICE);
    await expect(postHire(ALICE, base, deps())).rejects.toThrow(/Agree/);
    expect(db.rows('openswarm_attestations')).toHaveLength(0);
    expect(consentText(24)).toContain('waits 24 hours');
    expect(consentText(24)).toContain('open licence or the public domain is listed as soon as it is paid for');
    expect(consentText(24)).toContain('A notice can void it at any time');
    expect(consentText(24)).toContain('I accept takedown');
    // One window for every basis is said as one rule.
    expect(consentText(24, 24)).toContain('It waits 24 hours before it is listed');
  });

  it('registers a signed attestation and a signed offer, and answers the payment page', async () => {
    unlock(ALICE);
    const posted = await postHire(ALICE, { ...base, consent: true }, deps());
    const key = await requesterPublicKey(ALICE);
    expect(posted.paymentUrl).toBe('https://coinpayportal.com/pay/pay-1');

    // The attestation is the member's signed consent. An open licence has no
    // claim window, so it is honoured as it is written.
    const [attestation] = db.rows('openswarm_attestations');
    expect(attestation).toMatchObject({
      id: posted.attestationId,
      requester_key: key,
      visibility: 'public',
      basis: 'open-license',
      license: 'CC-BY-4.0',
      infohash_v1: HASH,
      status: 'honoured',
      claim_window_ends_at: new Date(T0).toISOString(),
      notice_endpoint: 'mailto:legal@bittorrented.com',
    });
    expect(attestation.honoured_at).toBe(new Date(T0).toISOString());
    const signed = attestation.record as SignedRecord;
    expect(signed.acceptsTakedown).toBe(true);
    expect(verifiedBy(signed, key as string)).toBe(true);
    expect(recordId(signed)).toBe(posted.attestationId);
    expect(hub.sha256Hex(String(attestation.readme))).toBe(attestation.readme_sha256);

    // The offer is signed with the same key, asks for one seeder, and is not funded yet.
    const [offer] = db.rows('openswarm_offers');
    expect(offer).toMatchObject({ id: posted.offerId, requester_key: key, status: 'unpaid', seeders_min: 1, seeders_max: 1, budget_usd: 0.8, fee_usd: 0.2 });
    expect(offer.trackers).toEqual(['udp://tracker.test:1337']);
    expect(verifiedBy(offer.record as SignedRecord, key as string)).toBe(true);
    // With no window to wait out, its term starts as it is written.
    expect(offer.starts_at).toBe(new Date(T0).toISOString());
    expect(offer.expires_at).toBe(new Date(T0 + 30 * 24 * HOUR).toISOString());

    // The payment is for the quoted total and carries what the webhook dispatches on.
    expect(payments[0]).toMatchObject({
      amount: 1,
      metadata: { type: OFFER_PAYMENT_TYPE, offerId: posted.offerId },
      webhookUrl: 'https://bittorrented.com/api/webhooks/coinpayportal',
    });
    expect(payments[0].redirectUrl).toContain('/swarm?offer=');
  });

  it("keeps the claim window for a basis that is the requester's word: claimed, and the term starts when it ends", async () => {
    unlock(ALICE);
    const posted = await postHire(ALICE, { ...owned, consent: true }, { ...deps(), env: takesOwn });
    const [attestation] = db.rows('openswarm_attestations');
    expect(attestation).toMatchObject({ id: posted.attestationId, basis: 'own', status: 'claimed', claim_window_ends_at: new Date(T0 + 24 * HOUR).toISOString() });
    const [offer] = db.rows('openswarm_offers');
    expect(offer.starts_at).toBe(new Date(T0 + 24 * HOUR).toISOString());
    expect(offer.expires_at).toBe(new Date(T0 + 24 * HOUR + 30 * 24 * HOUR).toISOString());
  });

  it('keeps the request when the payment page cannot be made', async () => {
    unlock(ALICE);
    const down = {
      ...deps(),
      createPayment: async () => {
        throw new Error('CoinPay is down');
      },
    };
    const posted = await postHire(ALICE, { ...base, consent: true }, down);
    expect(posted).toMatchObject({ paymentUrl: null, paymentError: 'Checkout is not available right now' });
    expect((await listMyRequests(ALICE)).requests).toMatchObject([{ offerId: posted.offerId, state: 'unpaid', chargeUsd: 1 }]);
  });

  it('never sends the browser anywhere but a CoinPay payment page', async () => {
    unlock(ALICE);
    const elsewhere = { ...deps(), createPayment: async () => ({ payment: { id: 'p' }, paymentUrl: 'https://evil.test/pay/p' }) };
    const posted = await postHire(ALICE, { ...base, consent: true }, elsewhere);
    expect(posted.paymentUrl).toBeNull();
  });

  it("puts a second request for the same torrent on the member's own standing claim", async () => {
    unlock(ALICE);
    const first = await postHire(ALICE, { ...base, consent: true }, deps());
    // Asked again on another basis: the signed claim is what stands, and the quote says so.
    const second = await postHire(ALICE, { ...base, basis: 'own', days: 7, consent: true }, deps());
    expect(second.attestationId).toBe(first.attestationId);
    expect(second.offerId).not.toBe(first.offerId);
    expect(second.quote.house.takes).toBe(true);
    expect(db.rows('openswarm_attestations')).toHaveLength(1);
  });

  it('posts a bare infohash at the size on record, whatever size was typed', async () => {
    unlock(ALICE);
    const known = { infohash: HASH, name: 'On record', sizeBytes: 5 * GIB };
    const posted = await postHire(ALICE, { ...base, magnet: HASH, sizeBytes: 1, consent: true }, { ...deps(), lookup: async () => known });
    expect(posted.quote).toMatchObject({ infohash: HASH, name: 'On record', sizeBytes: 5 * GIB, sizeFrom: 'index' });
    expect(db.rows('openswarm_offers')[0]).toMatchObject({ size_bytes: 5 * GIB });
  });

  it('refuses a request no seeder will take, before anything is signed or charged', async () => {
    unlock(ALICE);
    // Their own work: outside what our seedboxes accept, and no other seeder exists.
    await expect(postHire(ALICE, { ...base, basis: 'own', license: undefined, consent: true }, deps())).rejects.toMatchObject({
      status: 409,
      message: expect.stringMatching(/No other seeder is connected yet, so it was not posted and nothing was charged/),
    });
    expect(db.rows('openswarm_attestations')).toHaveLength(0);
    expect(db.rows('openswarm_offers')).toHaveLength(0);
  });

  it("refuses a second member's claim on the same torrent before taking any money", async () => {
    unlock(ALICE);
    unlock(BOB);
    await postHire(ALICE, { ...base, consent: true }, deps());
    await expect(postHire(BOB, { ...base, consent: true }, deps())).rejects.toMatchObject({ status: 409 });
    expect(payments).toHaveLength(1);
    expect(db.rows('openswarm_offers')).toHaveLength(1);
  });
});

describe('paying for an offer', () => {
  async function posted(request: Record<string, unknown> = base, with_: Parameters<typeof postHire>[2] = deps()): Promise<{ offerId: string; key: string }> {
    unlock(ALICE);
    const out = await postHire(ALICE, { ...request, consent: true }, with_);
    return { offerId: out.offerId, key: (await requesterPublicKey(ALICE)) as string };
  }
  const postedOwn = () => posted(owned, { ...deps(), env: takesOwn });
  const confirmed = (offerId: string, paymentId: string, amountUsd?: string) =>
    handleOfferWebhook({ type: 'payment.confirmed', paymentId, amountUsd, metadata: { type: OFFER_PAYMENT_TYPE, offerId } });

  it('checks out only for the requester who owns the offer', async () => {
    const { offerId, key } = await posted();
    const stranger = publicKeyOf(generatePrivateKey());
    await expect(checkoutOffer(offerId, stranger, {}, deps())).rejects.toMatchObject({ status: 404, message: 'no such offer' });
    await expect(checkoutOffer('sha256:nothing', key, {}, deps())).rejects.toMatchObject({ status: 404 });

    const again = await checkoutOffer(offerId, key, { blockchain: 'USDC_POL' }, deps());
    expect(again).toMatchObject({ offerId, amountUsd: 1, totalUsd: '1.000000', paymentUrl: 'https://coinpayportal.com/pay/pay-2' });
    expect(payments[1]).toMatchObject({ blockchain: 'USDC_POL', amount: 1 });
  });

  it('funds the offer once, however many times CoinPay says so', async () => {
    const { offerId } = await posted();
    expect(await confirmed(offerId, 'pay-1')).toEqual({ handled: true, action: 'paid', grantId: offerId });
    const [row] = db.rows('openswarm_offers');
    expect(row).toMatchObject({ status: 'pending', payment_id: 'pay-1' });
    const paidAt = row.paid_at;

    // A redelivery, and the forwarded event that follows a confirmed one.
    expect(await confirmed(offerId, 'pay-1')).toEqual({ handled: true, action: 'already_paid', grantId: offerId });
    expect(await handleOfferWebhook({ type: 'payment.forwarded', paymentId: 'pay-1', metadata: { offerId } })).toMatchObject({ action: 'already_paid' });
    expect(db.rows('openswarm_offers')[0]).toMatchObject({ status: 'pending', paid_at: paidAt });
  });

  it('lists an open-licence offer the moment it is funded, and a seeder can take it at once', async () => {
    const { offerId } = await posted();
    // Not paid for, not listed.
    expect(await hub.listMarket()).toHaveLength(0);
    await confirmed(offerId, 'pay-1');
    expect((await hub.listMarket()).map((row) => row.offer.id)).toEqual([offerId]);
    // Nothing was left for the housekeeping pass to do.
    expect(await hub.honourDueClaims(new Date())).toBe(0);

    const seederPrivate = generatePrivateKey();
    const seeder = publicKeyOf(seederPrivate);
    await hub.registerParty({ key: seeder, payoutAddress: '0xabc', payoutNetwork: 'eip155:8453' });
    const sig = signRecord(hub.leaseRequestRecord(offerId, seeder), seederPrivate).sig;
    expect(await hub.takeLease({ offerId, seederKey: seeder, sig })).toMatchObject({ offerId, status: 'fetching' });
  });

  it("lists an offer on the requester's own word only once it is funded AND its claim window has passed", async () => {
    const { offerId } = await postedOwn();
    expect(await hub.listMarket()).toHaveLength(0);
    await confirmed(offerId, 'pay-1');
    // Funded, but the claim is still inside its window.
    expect(await hub.honourDueClaims(new Date())).toBe(0);
    expect(await hub.listMarket()).toHaveLength(0);
    vi.setSystemTime(T0 + 25 * HOUR);
    expect(await hub.honourDueClaims(new Date())).toBe(1);
    expect((await hub.listMarket()).map((row) => row.offer.id)).toEqual([offerId]);
  });

  it('lets nobody take a lease inside the claim window, even with the offer id in hand', async () => {
    const { offerId } = await postedOwn();
    await confirmed(offerId, 'pay-1');
    const seederPrivate = generatePrivateKey();
    const seeder = publicKeyOf(seederPrivate);
    await hub.registerParty({ key: seeder, payoutAddress: '0xabc', payoutNetwork: 'eip155:8453' });
    const sig = signRecord(hub.leaseRequestRecord(offerId, seeder), seederPrivate).sig;
    await expect(hub.takeLease({ offerId, seederKey: seeder, sig })).rejects.toMatchObject({ status: 409, message: 'that offer is not listed yet' });

    vi.setSystemTime(T0 + 25 * HOUR);
    await hub.honourDueClaims(new Date());
    expect(await hub.takeLease({ offerId, seederKey: seeder, sig })).toMatchObject({ offerId, status: 'fetching' });
  });

  it('does not let a small payment that only names the offer fund it', async () => {
    const { offerId } = await posted();
    // Not the payment our checkout made, and not enough money either.
    expect(await confirmed(offerId, 'someone-elses-payment', '0.10')).toMatchObject({ handled: false, action: 'payment_does_not_cover_offer' });
    expect(await confirmed(offerId, 'someone-elses-payment')).toMatchObject({ handled: false });
    expect(db.rows('openswarm_offers')[0].status).toBe('unpaid');
  });

  it('accepts an earlier payment page the member paid after opening a second one', async () => {
    const { offerId, key } = await posted();
    await checkoutOffer(offerId, key, {}, deps()); // pay-2 is now the bound one
    expect(await confirmed(offerId, 'pay-1', '1.00')).toMatchObject({ handled: true, action: 'paid' });
    expect(db.rows('openswarm_offers')[0]).toMatchObject({ status: 'pending', payment_id: 'pay-1' });
  });

  it('keeps an offer at the price it was quoted, when the hub\'s part has changed since', async () => {
    const { offerId, key } = await posted();
    // Posted before 2026-12-30: a $1.00 budget and 1 percent.
    Object.assign(db.rows('openswarm_offers')[0], { budget_usd: 1, fee_usd: 0.01 });
    expect((await listMyRequests(ALICE)).requests[0].chargeUsd).toBe(1.01);
    expect(await checkoutOffer(offerId, key, {}, deps())).toMatchObject({ amountUsd: 1.01, totalUsd: '1.010000' });
    expect(await confirmed(offerId, 'pay-1', '1.01')).toMatchObject({ handled: true, action: 'paid' });
  });

  it('answers an unknown offer without retrying, and leaves an expired payment unpaid', async () => {
    const { offerId, key } = await posted();
    expect(await confirmed('sha256:nothing', 'pay-9')).toEqual({ handled: false, action: 'grant_not_found' });
    expect(await handleOfferWebhook({ type: 'payment.confirmed', paymentId: 'pay-9', metadata: {} })).toEqual({ handled: false, action: 'grant_not_found' });
    expect(await handleOfferWebhook({ type: 'payment.expired', paymentId: 'pay-1', metadata: { offerId } })).toMatchObject({ handled: true, action: 'expired' });
    expect(db.rows('openswarm_offers')[0].status).toBe('unpaid');
    // The member can simply open a new payment page.
    expect((await checkoutOffer(offerId, key, {}, deps())).paymentUrl).toContain('/pay/pay-2');
  });

  it('will not open a payment page for an offer that is funded, voided or past its term', async () => {
    const { offerId, key } = await posted();
    await confirmed(offerId, 'pay-1');
    await expect(checkoutOffer(offerId, key, {}, deps())).rejects.toMatchObject({ status: 409, message: 'that offer is already funded' });

    const [attestation] = db.rows('openswarm_attestations');
    await hub.voidAttestation(String(attestation.id), 'a notice');
    await expect(checkoutOffer(offerId, key, {}, deps())).rejects.toMatchObject({ status: 409, message: 'that offer was voided' });
    expect(await confirmed(offerId, 'pay-1')).toMatchObject({ handled: true, action: 'offer_voided' });
  });
});

describe('where a request stands', () => {
  it('goes from unpaid straight to listed for an open licence, with no wait', async () => {
    unlock(ALICE);
    const { offerId } = await postHire(ALICE, { ...base, consent: true }, deps());
    const stateNow = async () => (await listMyRequests(ALICE)).requests[0];
    expect(await stateNow()).toMatchObject({ offerId, state: 'unpaid' });
    await handleOfferWebhook({ type: 'payment.confirmed', paymentId: 'pay-1', metadata: { offerId } });
    expect(await stateNow()).toMatchObject({ state: 'listed', seeders: 0, fetching: 0 });
  });

  it('walks unpaid, waiting, listed, seeded and ended', async () => {
    unlock(ALICE);
    const { offerId } = await postHire(ALICE, { ...owned, days: 2, consent: true }, { ...deps(), env: takesOwn });
    const stateNow = async () => (await listMyRequests(ALICE)).requests[0];
    expect(await stateNow()).toMatchObject({ offerId, state: 'unpaid', description: 'A public dataset', infohash: HASH, days: 2 });

    await handleOfferWebhook({ type: 'payment.confirmed', paymentId: 'pay-1', metadata: { offerId } });
    expect(await stateNow()).toMatchObject({ state: 'waiting', claimWindowEndsAt: new Date(T0 + 24 * HOUR).toISOString() });

    vi.setSystemTime(T0 + 25 * HOUR);
    await hub.honourDueClaims(new Date());
    expect(await stateNow()).toMatchObject({ state: 'listed', seeders: 0, fetching: 0 });

    // A seeder takes it, then proves a period.
    const seederPrivate = generatePrivateKey();
    const seeder = publicKeyOf(seederPrivate);
    await hub.registerParty({ key: seeder, payoutAddress: '0xabc', payoutNetwork: 'eip155:8453' });
    const lease = await hub.takeLease({ offerId, seederKey: seeder, sig: signRecord(hub.leaseRequestRecord(offerId, seeder), seederPrivate).sig });
    expect(await stateNow()).toMatchObject({ state: 'listed', seeders: 0, fetching: 1 });
    await hub.reportProof({ leaseId: lease.id, period: 0, kind: 'probe', passed: true });
    expect(await stateNow()).toMatchObject({ state: 'seeded', seeders: 1, fetching: 0 });

    vi.setSystemTime(T0 + 24 * HOUR + 2 * 24 * HOUR + 1);
    expect(await hub.settleExpiredOffers(new Date())).toBe(1);
    expect(await stateNow()).toMatchObject({ state: 'ended' });
  });

  it('says voided when the claim was voided', () => {
    const entry = {
      offer: { status: 'active', expiresAt: new Date(T0 + HOUR).toISOString() },
      attestation: { status: 'voided' },
      leases: ['voided'],
    } as unknown as Parameters<typeof requestState>[0];
    expect(requestState(entry, new Date(T0)).state).toBe('voided');
  });

  it('has nothing to list for an account that never posted', async () => {
    expect(await listMyRequests(BOB)).toEqual({ publicKey: null, requests: [] });
  });
});

describe('the hub housekeeping this depends on', () => {
  it('honours every due claim it can, even when one of them never can be', async () => {
    // Two keys claim the same infohash, which the hub accepts while neither is
    // honoured; a third claim is unrelated. One UPDATE over all three would
    // have failed on the unique index and honoured none.
    const claim = async (infohash: string, basis = 'own'): Promise<string> => {
      const priv = generatePrivateKey();
      const record = {
        openswarm: '0.1',
        type: 'pay2seed.attestation',
        requester: publicKeyOf(priv),
        visibility: 'public',
        basis,
        subject: { infohashV1: infohash },
        readme: '# r\n\ntext\n',
        readmeSha256: hub.sha256Hex('# r\n\ntext\n'),
        notice: 'mailto:legal@bittorrented.com',
        acceptsTakedown: true,
        createdAt: new Date().toISOString(),
      };
      return (await hub.registerAttestation({ ...record, sigs: [signRecord(record, priv)] })).id;
    };
    const first = await claim(HASH);
    const second = await claim(HASH);
    const other = await claim('b'.repeat(40));

    vi.setSystemTime(T0 + 25 * HOUR);
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await hub.honourDueClaims(new Date())).toBe(2);
    expect(warned).toHaveBeenCalledTimes(1);
    warned.mockRestore();
    const status = (id: string) => db.rows('openswarm_attestations').find((row) => row.id === id)?.status;
    expect([status(first), status(second), status(other)]).toEqual(['honoured', 'claimed', 'honoured']);
  });

  it('honours an open claim as it is written, and one written under the old day-long window on the next pass', async () => {
    const claim = async (infohash: string): Promise<string> => {
      const priv = generatePrivateKey();
      const record = {
        openswarm: '0.1',
        type: 'pay2seed.attestation',
        requester: publicKeyOf(priv),
        visibility: 'public',
        basis: 'public-domain',
        subject: { infohashV1: infohash },
        readme: '# r\n\ntext\n',
        readmeSha256: hub.sha256Hex('# r\n\ntext\n'),
        notice: 'mailto:legal@bittorrented.com',
        acceptsTakedown: true,
        createdAt: new Date().toISOString(),
      };
      return (await hub.registerAttestation({ ...record, sigs: [signRecord(record, priv)] })).id;
    };
    const status = (id: string) => db.rows('openswarm_attestations').find((row) => row.id === id)?.status;
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const first = await claim(HASH);
    expect(status(first)).toBe('honoured');
    // A second key on the same infohash is accepted on this basis, but one
    // infohash has one honoured claim: it stays claimed, and that is logged.
    const second = await claim(HASH);
    expect(status(second)).toBe('claimed');
    expect(warned).toHaveBeenCalledTimes(1);

    // A claim from before this rule: still `claimed`, its stored window a day out.
    const old = await claim('c'.repeat(40));
    const row = db.rows('openswarm_attestations').find((entry) => entry.id === old);
    Object.assign(row as object, { status: 'claimed', honoured_at: null, claim_window_ends_at: new Date(T0 + 24 * HOUR).toISOString() });
    expect(await hub.honourDueClaims(new Date())).toBe(1);
    expect(status(old)).toBe('honoured');
    expect(status(second)).toBe('claimed');
    warned.mockRestore();
  });
});
