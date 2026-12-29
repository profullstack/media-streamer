/**
 * Pass/grant payments (VOD, seedbox rentals, IPTV resale passes) settled from
 * the ONE CoinPay webhook.
 *
 * CoinPay delivers every event for a business to that business's single
 * webhook_url (https://bittorrented.com/api/webhooks/coinpayportal); the
 * per-payment `webhook_url` these checkouts used to send is not where events
 * go. So the main route reads `metadata.type` and hands the event to the
 * matching grant handler here. Each handler is idempotent on the CoinPay
 * payment id: a grant flips to paid once (a conditional update), so a
 * redelivery or confirmed-then-forwarded pair credits the provider once.
 */

import { handleVodWebhook } from '@/lib/vod';
import { handleShareWebhook } from '@/lib/seedbox/shares';
import { handleIptvShareWebhook } from '@/lib/iptv/shares';
import { getRentalService } from '@/lib/seedbox/rental/service';
import { OFFER_PAYMENT_TYPE, handleOfferWebhook } from '@/lib/openswarm/hire';

/** The `metadata.type` each grant checkout sets, as stored on the CoinPay payment. */
// seedbox_gb: a prepaid GB pack for the BitTorrented seedbox (src/lib/seedbox/rental).
// pay2seed_offer: the budget of a hire-a-seeder offer on the swarm market (src/lib/openswarm/hire.ts).
export const GRANT_KINDS = ['vod', 'seedbox_share', 'iptv_share', 'seedbox_gb', OFFER_PAYMENT_TYPE] as const;
export type GrantKind = (typeof GRANT_KINDS)[number];

export function grantKindOf(metadata: Record<string, unknown> | null | undefined): GrantKind | null {
  const type = metadata?.type;
  return typeof type === 'string' && (GRANT_KINDS as readonly string[]).includes(type) ? (type as GrantKind) : null;
}

export interface GrantWebhookInput {
  type: string;
  paymentId: string;
  amountCrypto?: string | null;
  currency?: string | null;
  blockchain?: string | null;
  txHash?: string | null;
  /** What was paid, in USD, as CoinPay reports it. Only the offer handler reads it. */
  amountUsd?: string | number | null;
  /** The payment's own metadata. An offer is found by the id its checkout put there. */
  metadata?: Record<string, unknown> | null;
}

export interface GrantWebhookOutcome {
  handled: boolean;
  action: string;
  grantId?: string;
}

export async function dispatchGrantWebhook(kind: GrantKind, input: GrantWebhookInput): Promise<GrantWebhookOutcome> {
  const payload = {
    type: input.type,
    paymentId: input.paymentId,
    amountCrypto: input.amountCrypto ?? null,
    currency: input.currency ?? null,
    blockchain: input.blockchain ?? input.currency ?? null,
    txHash: input.txHash ?? null,
  };
  switch (kind) {
    case 'vod':
      return handleVodWebhook(payload);
    case 'seedbox_share':
      return handleShareWebhook(payload);
    case 'iptv_share':
      return handleIptvShareWebhook(payload);
    case 'seedbox_gb':
      return getRentalService().handleWebhook({ type: payload.type, paymentId: payload.paymentId });
    case OFFER_PAYMENT_TYPE: {
      const result = await handleOfferWebhook({
        type: payload.type,
        paymentId: payload.paymentId,
        amountUsd: input.amountUsd ?? null,
        metadata: input.metadata ?? null,
      });
      // Seeding starts when the money lands, not at the next scheduled pass.
      if (result.action === 'paid') startHouseSeeder();
      return result;
    }
  }
}

/**
 * One pass of the house seeder, started and not waited for: the webhook has to
 * answer CoinPay quickly, and a pass talks to every seedbox in the pool. The
 * scheduled pass (/api/cron/openswarm-house) is still what verifies and what
 * retries; this only saves a paid request the wait for it. Loaded on demand so
 * the other grant kinds do not pull the seeder in.
 */
function startHouseSeeder(): void {
  void import('@/lib/openswarm/house')
    .then(({ houseTick }) => houseTick())
    .catch((error: unknown) => {
      console.error('[openswarm-house] the pass started by a payment failed', error instanceof Error ? error.message : error);
    });
}
