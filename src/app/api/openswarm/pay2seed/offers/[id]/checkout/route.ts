/**
 * @route POST /api/openswarm/pay2seed/offers/[id]/checkout: pay for an unpaid offer.
 *
 * Answers a CoinPay payment page for the offer's budget plus the hub's 1
 * percent, for the member whose requester key owns the offer. An offer stayed
 * `unpaid` for ever before this existed: nothing could fund one. The one
 * CoinPay webhook settles the payment (metadata.type = pay2seed_offer) and
 * `markOfferPaid` moves the offer to `pending`.
 *
 * Paying needs no vault: owning the offer is decided by the account's public
 * key, and nothing is signed here.
 */
import { NextRequest } from 'next/server';
import { getCurrentUser } from '@/lib/auth';
import { requesterPublicKey } from '@/lib/openswarm/account-key';
import { checkoutOffer } from '@/lib/openswarm/hire';
import { body, failed, json } from '@/lib/openswarm/route-helpers';

export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const user = await getCurrentUser();
  if (!user) return json({ error: 'Authentication required' }, 401);
  try {
    const { id } = await params;
    const input = await body<{ blockchain?: unknown }>(request);
    const key = await requesterPublicKey(user.id);
    // An account with no key owns no offer; it answers like a missing one.
    if (!key) return json({ error: 'no such offer' }, 404);
    return json(await checkoutOffer(decodeURIComponent(id), key, { blockchain: input.blockchain }));
  } catch (error) {
    return failed(error);
  }
}
