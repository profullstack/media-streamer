import React from 'react';
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';

import type { HouseLease } from '@/lib/openswarm/house/repository';
import { buildOfferStats, type OfferStatsInput } from '@/lib/openswarm/stats';
import type { Attestation, Lease, Offer } from '@/lib/openswarm/types';
import { SeedingPanel } from './seeding-panel';

const NOW = new Date('2026-12-29T18:00:00.000Z');
const SIZE = 122_517_889;

// The offer this panel was written for, as it stood an hour after it was paid.
const OFFER = {
  id: 'sha256:offer',
  attestationId: 'sha256:claim',
  sizeBytes: SIZE,
  days: 30,
  seedersMin: 1,
  seedersMax: 1,
  budgetUsd: '1.000001',
  spentUsd: '0.008333',
  proofEveryHours: 6,
  status: 'active',
  expiresAt: '2027-01-29T02:42:47.000Z',
} as Offer;
const CLAIM = { status: 'honoured', claimWindowEndsAt: null } as Attestation;
const LEASE = {
  id: 'sha256:lease',
  offerId: 'sha256:offer',
  earnedUsd: '0.008333',
  periodsProven: 1,
  periodsFailed: 0,
  status: 'proven',
  startsAt: '2026-12-29T16:55:03.000Z',
  endsAt: '2027-01-29T02:42:47.000Z',
} as Lease;
const ROW = {
  leaseId: 'sha256:lease',
  offerId: 'sha256:offer',
  hostId: 'host-vienna',
  measuredBytes: SIZE,
  status: 'held',
  seen: { status: 'seeding', peers: 6, progress: 100, uploadedBytes: 18_658, at: '2026-12-29T17:57:00.000Z' },
} as HouseLease;

function input(patch: Partial<OfferStatsInput> = {}): OfferStatsInput {
  return {
    offer: OFFER,
    attestation: CLAIM,
    leases: [LEASE],
    proofs: [{ leaseId: 'sha256:lease', period: 0, passed: true, detail: `seeding ${SIZE} bytes to 6 peers`, at: '2026-12-29T16:55:18.000Z' }],
    houseRows: [ROW],
    regions: new Map([['host-vienna', 'Vienna, AT']]),
    ...patch,
  };
}

/** The panel as a reader gets it: its text, one piece per line. */
function text(patch: Partial<OfferStatsInput> = {}): string {
  const html = renderToStaticMarkup(<SeedingPanel stats={buildOfferStats(input(patch), NOW)} now={NOW} />);
  return html
    .replace(/<[^>]+>/g, '\n')
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, '&')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .join('\n');
}

describe('the Seeding panel of an offer page', () => {
  it('tells the person who paid that it is seeding, and shows what that rests on', () => {
    const panel = text();
    for (const line of [
      'Seeding now',
      '1 seedbox is seeding this torrent, paid for until 29 Jan 2027.',
      '1 of 1 wanted',
      'Peers connected',
      'read 3 minutes ago, every 5 minutes',
      '18.2 KiB',
      '117 MiB of 117 MiB',
      'the whole torrent',
      '29 Dec 2026, 16:55 UTC',
      '31 days left',
      '1 of 1 (100%)',
      'one every 6 hours',
      'Passed 65 minutes ago',
      'seeding all 117 MiB to 6 peers',
      '29 Dec 2026, 22:55 UTC',
      '$0.0083 of $1.00',
      'BitTorrented seedbox, Vienna, AT',
      'Recent checks',
    ]) {
      expect(panel).toContain(line);
    }
    // None of the records' own words.
    expect(panel).not.toMatch(/honoured|proven|active/);
  });

  it('shows only the sentence for an offer nobody has paid for', () => {
    const panel = text({ offer: { ...OFFER, status: 'unpaid', spentUsd: '0.000000' } as Offer, leases: [], proofs: [], houseRows: [] });
    expect(panel).toBe('Not paid\nNot paid yet. Nothing is seeded until it is.');
  });

  it('warns when the seedbox has gone quiet', () => {
    const panel = text({ houseRows: [{ ...ROW, seen: { ...ROW.seen!, at: '2026-12-29T17:00:00.000Z' } } as HouseLease] });
    expect(panel).toContain('Last reached 60 minutes ago: seeding, 6 peers');
    expect(panel).toContain('The seedbox has not answered since.');
    expect(panel).toContain('unknown');
    expect(panel).toContain('the seedbox has not answered lately');
  });
});
