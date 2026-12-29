/**
 * @route GET  /api/openswarm/hire: the member's own requests and what the form needs.
 * @route POST /api/openswarm/hire: quote a request, or sign and post it.
 *
 * The form on /swarm talks to this. A quote (`quoteOnly`) is free and commits
 * nobody to anything. Posting registers the attestation and the offer, signed
 * with the member's requester key, and answers the CoinPay payment page.
 *
 * The key is sealed in the member's key vault, so posting needs the vault
 * unlocked and answers 423 with the usual message otherwise. Quoting, listing
 * and paying never need it.
 */
import { NextRequest } from 'next/server';
import { getCurrentUser } from '@/lib/auth';
import { BASIS_WORDS, consentText, knownTorrentFor, listMyRequests, postHire, quoteHire, readHireRequest } from '@/lib/openswarm/hire';
import { houseBases } from '@/lib/openswarm/house/policy';
import { body, failed, json } from '@/lib/openswarm/route-helpers';
import { CLAIM_WINDOW_HOURS, MAX_OFFER_DAYS } from '@/lib/openswarm/service';
import { BASES } from '@/lib/openswarm/types';
import { VaultLockedError, dataKeyFor, getVaultSeal, vaultErrorBody } from '@/lib/vault';

export const dynamic = 'force-dynamic';

export async function GET() {
  const user = await getCurrentUser();
  if (!user) return json({ error: 'Authentication required' }, 401);
  try {
    const mine = await listMyRequests(user.id);
    const house = houseBases();
    return json({
      ...mine,
      consent: consentText(),
      claimHours: CLAIM_WINDOW_HOURS,
      maxDays: MAX_OFFER_DAYS,
      // `personal` is for a private swarm, which this form cannot post.
      bases: BASES.map((basis) => ({ basis, words: BASIS_WORDS[basis], postable: basis !== 'personal', houseTakes: house.includes(basis) })),
    });
  } catch (error) {
    return failed(error);
  }
}

export async function POST(request: NextRequest) {
  const user = await getCurrentUser();
  if (!user) return json({ error: 'Authentication required' }, 401);
  try {
    const input = await body<Record<string, unknown>>(request);
    // The quote looks the torrent up the same way the real request will, so the
    // price shown is for the size on record, not for a number typed in.
    if (input.quoteOnly) return json({ quote: quoteHire(readHireRequest(input, await knownTorrentFor(input))), consent: consentText() });

    // Say which of the two it is: no vault yet, or a vault that is locked.
    if (!dataKeyFor(user.id)) {
      throw new VaultLockedError((await getVaultSeal(user.id)) ? 'vault_locked' : 'vault_missing');
    }
    return json(await postHire(user.id, input), 201);
  } catch (error) {
    const locked = vaultErrorBody(error);
    if (locked) return json(locked.body, locked.status);
    return failed(error);
  }
}
