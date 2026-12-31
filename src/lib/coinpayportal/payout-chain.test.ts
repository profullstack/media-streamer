import { describe, expect, it } from 'vitest';
import { PAYOUT_BLOCKCHAINS, pickPayoutBlockchain } from './payout-chain';

describe('pickPayoutBlockchain', () => {
  it('pays a seller on the chain of their payout wallet, Nano (XNO) included', () => {
    expect(pickPayoutBlockchain('NANO', 'SOL')).toBe('NANO');
    expect(pickPayoutBlockchain('USDC_POL', 'SOL')).toBe('USDC_POL');
    expect(PAYOUT_BLOCKCHAINS).toContain('NANO');
  });

  it('falls back for a chain CoinPay is not asked to forward on, or none', () => {
    expect(pickPayoutBlockchain('BTC', 'SOL')).toBe('SOL');
    expect(pickPayoutBlockchain('nano', 'SOL')).toBe('SOL');
    expect(pickPayoutBlockchain(null, 'SOL')).toBe('SOL');
    expect(pickPayoutBlockchain(undefined, 'POL')).toBe('POL');
  });
});
