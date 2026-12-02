/**
 * The only place a GB checkout may send the browser: CoinPay's own payment pages.
 * Checked on the server before answering and again in the browser before navigating,
 * so a bad upstream answer can never become an open redirect.
 */

export const COINPAY_ORIGIN = 'https://coinpayportal.com';

export function isCoinPayPaymentUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    return url.origin === COINPAY_ORIGIN && url.pathname.startsWith('/pay/');
  } catch {
    return false;
  }
}
