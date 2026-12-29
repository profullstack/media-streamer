/**
 * A swarm offer's payment arrives at the ONE business webhook like every other
 * pass payment, and is dispatched on metadata.type = pay2seed_offer. These post
 * real-shaped, really signed CoinPay payloads at the real route and check the
 * offer is funded exactly once, whatever CoinPay repeats.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import crypto from 'crypto';

const { SECRET, handleWebhook, state } = vi.hoisted(() => ({
  SECRET: 'whsec_offer_routing_test',
  handleWebhook: vi.fn(),
  state: { db: null as unknown },
}));

vi.mock('@/lib/coinpayportal/client', async () => {
  const actual = await vi.importActual<typeof import('@/lib/coinpayportal/client')>('@/lib/coinpayportal/client');
  const client = new actual.CoinPayPortalClient({ apiKey: 'cp_live_test', businessId: 'biz', webhookSecret: SECRET });
  return { ...actual, getCoinPayPortalClient: () => client };
});
// The subscription path must never see an offer payment.
vi.mock('@/lib/coinpayportal/webhook-handler', () => ({ getWebhookHandler: () => ({ handleWebhook }) }));
vi.mock('@/lib/coinpayportal/session-payments', () => ({ adoptSessionPayment: vi.fn() }));
vi.mock('@/lib/argontv/webhook', () => ({ processIptvWebhook: vi.fn() }));
vi.mock('@/lib/supabase/client', () => ({ getServerClient: vi.fn(() => ({})) }));
vi.mock('@/lib/supabase', () => ({ createServerClient: () => state.db }));

import { MemoryDb } from '@/lib/openswarm/testing/memory-db';
import { POST } from './route';

const MAIN = 'https://bittorrented.com/api/webhooks/coinpayportal';
const OFFER = 'sha256:offer';
const PAYMENT = '0b7f3c1e-5555-4a2b-9c3d-000000000005';

function coinpayBody(type: string, paymentId: string, metadata: Record<string, string>, amountUsd = '1.01'): string {
  return JSON.stringify({
    id: `evt_${paymentId}_${type}`,
    type,
    data: { payment_id: paymentId, status: type.split('.')[1], amount_usd: amountUsd, amount_crypto: '1.010000', currency: 'USDC_POL', tx_hash: '0xabc', metadata },
    created_at: new Date().toISOString(),
    business_id: '00000000-0000-4000-8000-00000000b170',
  });
}

function signed(raw: string, secret = SECRET): NextRequest {
  const t = Math.floor(Date.now() / 1000);
  const v1 = crypto.createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex');
  return new NextRequest(MAIN, { method: 'POST', headers: { 'content-type': 'application/json', 'x-coinpay-signature': `t=${t},v1=${v1}` }, body: raw });
}

let db: MemoryDb;
const offer = () => db.rows('openswarm_offers')[0];

describe('an offer payment through the one CoinPay webhook', () => {
  beforeEach(() => {
    handleWebhook.mockReset();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    db = new MemoryDb();
    state.db = db;
    // An unpaid offer whose checkout made PAYMENT: a $1.00 budget, $1.01 with the hub's 1 percent.
    db.rows('openswarm_offers').push({
      id: OFFER,
      attestation_id: 'sha256:attestation',
      requester_key: `ed25519:${'a'.repeat(64)}`,
      visibility: 'public',
      size_bytes: 2 * 1024 ** 3,
      days: 30,
      seeders_min: 1,
      seeders_max: 1,
      price_usd_per_gib_month: 0.5,
      budget_usd: 1,
      spent_usd: 0,
      fee_usd: 0.01,
      proof_every_hours: 6,
      trackers: [],
      status: 'unpaid',
      payment_id: PAYMENT,
      paid_at: null,
      starts_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 30 * 86_400_000).toISOString(),
      created_at: new Date().toISOString(),
    });
  });

  it('confirmed funds the offer once; forwarded and a redelivery are no-ops', async () => {
    const meta = { type: 'pay2seed_offer', offerId: OFFER };
    const confirmed = await POST(signed(coinpayBody('payment.confirmed', PAYMENT, meta)));
    expect(confirmed.status).toBe(200);
    expect(await confirmed.json()).toMatchObject({ success: true, kind: 'pay2seed_offer', action: 'paid', grantId: OFFER });
    expect(offer()).toMatchObject({ status: 'pending', payment_id: PAYMENT });
    const paidAt = offer().paid_at;
    expect(paidAt).toBeTruthy();

    const forwarded = await POST(signed(coinpayBody('payment.forwarded', PAYMENT, meta)));
    expect(await forwarded.json()).toMatchObject({ success: true, action: 'already_paid' });
    const again = await POST(signed(coinpayBody('payment.confirmed', PAYMENT, meta)));
    expect(await again.json()).toMatchObject({ success: true, action: 'already_paid' });

    expect(offer()).toMatchObject({ status: 'pending', paid_at: paidAt });
    expect(handleWebhook).not.toHaveBeenCalled();
  });

  it('refuses a bad signature before touching the offer', async () => {
    const raw = coinpayBody('payment.confirmed', PAYMENT, { type: 'pay2seed_offer', offerId: OFFER });
    expect((await POST(signed(raw, 'not-the-secret'))).status).toBe(401);
    expect(offer().status).toBe('unpaid');
  });

  it('does not fund an offer from another, smaller payment that names it', async () => {
    const res = await POST(signed(coinpayBody('payment.confirmed', '0b7f3c1e-6666-4a2b-9c3d-000000000006', { type: 'pay2seed_offer', offerId: OFFER }, '0.05')));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ success: false, action: 'ignored:payment_does_not_cover_offer' });
    expect(offer().status).toBe('unpaid');
  });

  it('an unknown offer is a 200 no-op, and an expired payment leaves the offer unpaid', async () => {
    const unknown = await POST(signed(coinpayBody('payment.confirmed', PAYMENT, { type: 'pay2seed_offer', offerId: 'sha256:nothing' })));
    expect(unknown.status).toBe(200);
    expect(await unknown.json()).toMatchObject({ success: false, action: 'ignored:grant_not_found' });

    const expired = await POST(signed(coinpayBody('payment.expired', PAYMENT, { type: 'pay2seed_offer', offerId: OFFER })));
    expect(await expired.json()).toMatchObject({ success: true, action: 'expired' });
    expect(offer().status).toBe('unpaid');
  });
});
