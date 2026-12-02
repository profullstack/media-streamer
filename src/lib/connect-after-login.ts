/**
 * "Sign in with CoinPay / nixamp" for an account that has not connected it yet.
 *
 * A provider identity is only ever bound to an account by somebody signed in to
 * that account (by `sub`, never by the provider's email). So when the provider
 * button finds no bound account, the login page is sent a redirect that runs the
 * provider's connect flow: the member signs in with their email once, lands on
 * the connect flow, and from then on the provider button signs them in.
 */

import { sameOriginPath } from './safe-redirect';

export type ConnectProvider = 'coinpay' | 'nixamp';

const START: Record<ConnectProvider, string> = {
  coinpay: '/api/v1/coinpay/oauth/start',
  nixamp: '/api/v1/nixamp/oauth/start',
};

/** Where the visit was really going, with any connect step taken off the front. */
export function unwrapConnectPath(path: string | null | undefined, fallback = '/'): string {
  let current = sameOriginPath(path, fallback);
  for (let i = 0; i < 3; i += 1) {
    const url = new URL(current, 'https://same-origin.invalid');
    if (!Object.values(START).includes(url.pathname)) return current;
    current = sameOriginPath(url.searchParams.get('redirect'), fallback);
  }
  return fallback;
}

/** The path that connects the provider to the signed-in account, then goes on to `redirect`. */
export function connectAfterLoginPath(provider: ConnectProvider, redirect: string | null | undefined): string {
  const onward = unwrapConnectPath(redirect);
  const params = new URLSearchParams(provider === 'coinpay' ? { mode: 'link' } : { identity: '1' });
  params.set('redirect', onward);
  return `${START[provider]}?${params.toString()}`;
}
