/**
 * The chain a seller's payout wallet is paid on.
 *
 * When a seller (VOD provider, IPTV or seedbox share owner) sets a payout
 * wallet, CoinPay forwards the viewer's payment straight to it on that wallet's
 * chain, so the chain only has to be one CoinPay can forward on: the low-fee
 * ones the platform already takes, plus Nano (XNO), which has no network fee.
 * Nano is never a viewer's choice: without a payout wallet the payment goes to
 * the platform's business wallet, which may hold no Nano.
 */
import type { CryptoBlockchain } from './types';

export const PAYOUT_BLOCKCHAINS: readonly CryptoBlockchain[] = ['SOL', 'USDC_SOL', 'POL', 'USDC_POL', 'NANO'];

/** The requested payout chain if CoinPay can forward on it, else `fallback`. */
export function pickPayoutBlockchain(
  requested: string | null | undefined,
  fallback: CryptoBlockchain
): CryptoBlockchain {
  return requested && (PAYOUT_BLOCKCHAINS as readonly string[]).includes(requested)
    ? (requested as CryptoBlockchain)
    : fallback;
}
