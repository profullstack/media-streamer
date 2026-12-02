import { describe, expect, it } from 'vitest';
import { connectAfterLoginPath, unwrapConnectPath } from './connect-after-login';
import { sameOriginPath } from './safe-redirect';

describe('connect after login', () => {
  it('builds the CoinPay connect path, keeping where the visit was going', () => {
    const path = connectAfterLoginPath('coinpay', '/seedboxes?tab=hosted');
    expect(path).toBe('/api/v1/coinpay/oauth/start?mode=link&redirect=%2Fseedboxes%3Ftab%3Dhosted');
    expect(sameOriginPath(path)).toBe(path);
  });

  it('builds the nixamp connect path', () => {
    expect(connectAfterLoginPath('nixamp', '/watch-party?code=ABC')).toBe(
      '/api/v1/nixamp/oauth/start?identity=1&redirect=%2Fwatch-party%3Fcode%3DABC'
    );
  });

  it('never nests one connect step inside another', () => {
    const once = connectAfterLoginPath('coinpay', '/dht');
    expect(connectAfterLoginPath('nixamp', once)).toBe('/api/v1/nixamp/oauth/start?identity=1&redirect=%2Fdht');
    expect(unwrapConnectPath(once)).toBe('/dht');
    expect(unwrapConnectPath('/dht')).toBe('/dht');
  });

  it('refuses to carry an off-site redirect', () => {
    expect(connectAfterLoginPath('coinpay', 'https://evil.example/')).toBe('/api/v1/coinpay/oauth/start?mode=link&redirect=%2F');
    expect(unwrapConnectPath('/api/v1/coinpay/oauth/start?redirect=//evil.example')).toBe('/');
  });
});
