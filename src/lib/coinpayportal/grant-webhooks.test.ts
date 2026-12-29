/**
 * The one thing this dispatcher does beyond routing: a payment that funds a
 * hire-a-seeder offer starts a pass of the house seeder, so the torrent is on a
 * seedbox when the payer looks, not at the next scheduled pass.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const offer = vi.hoisted(() => ({ action: 'paid', tick: vi.fn(async () => ({ ran: true })) }));

vi.mock('@/lib/openswarm/hire', () => ({
  OFFER_PAYMENT_TYPE: 'pay2seed_offer',
  handleOfferWebhook: vi.fn(async () => ({ handled: true, action: offer.action, grantId: 'sha256:offer' })),
}));
vi.mock('@/lib/openswarm/house', () => ({ houseTick: offer.tick }));
vi.mock('@/lib/vod', () => ({ handleVodWebhook: vi.fn() }));
vi.mock('@/lib/seedbox/shares', () => ({ handleShareWebhook: vi.fn() }));
vi.mock('@/lib/iptv/shares', () => ({ handleIptvShareWebhook: vi.fn() }));
vi.mock('@/lib/seedbox/rental/service', () => ({ getRentalService: vi.fn() }));

const { dispatchGrantWebhook, grantKindOf } = await import('./grant-webhooks');

const paid = { type: 'payment.confirmed', paymentId: 'pay-1', amountUsd: '1.01', metadata: { type: 'pay2seed_offer', offerId: 'sha256:offer' } };
/** The pass is started and not waited for: let the dynamic import and its call run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  offer.action = 'paid';
  offer.tick.mockClear();
});

describe('a payment for a hire-a-seeder offer', () => {
  it('is routed by its metadata type', () => {
    expect(grantKindOf(paid.metadata)).toBe('pay2seed_offer');
  });

  it('starts the house seeder when it funds the offer, and answers without waiting for it', async () => {
    let finish: (value: { ran: boolean }) => void = () => {};
    offer.tick.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    const outcome = await dispatchGrantWebhook('pay2seed_offer', paid as never);
    expect(outcome).toMatchObject({ handled: true, action: 'paid' });
    await settle();
    expect(offer.tick).toHaveBeenCalledTimes(1);
    finish({ ran: true });
  });

  it('starts nothing for a redelivery or a payment that funded nothing', async () => {
    for (const action of ['already_paid', 'expired', 'offer_voided', 'payment_does_not_cover_offer']) {
      offer.action = action;
      await dispatchGrantWebhook('pay2seed_offer', paid as never);
    }
    await settle();
    expect(offer.tick).not.toHaveBeenCalled();
  });

  it('keeps a failed pass out of the answer to CoinPay', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    offer.tick.mockRejectedValueOnce(new Error('no seedbox answered'));
    await expect(dispatchGrantWebhook('pay2seed_offer', paid as never)).resolves.toMatchObject({ action: 'paid' });
    await settle();
    expect(logged).toHaveBeenCalledWith('[openswarm-house] the pass started by a payment failed', 'no seedbox answered');
    logged.mockRestore();
  });
});
