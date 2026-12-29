import { describe, expect, it } from 'vitest';

import type { HostReading, HouseLease } from './house/repository';
import type { ProofRow } from './service';
import { ago, buildOfferStats, formatBytes, formatUtc, verdictText, type OfferStatsInput } from './stats';
import type { Attestation, Lease, Offer } from './types';

const HOUR = 3_600_000;
const NOW = new Date('2026-12-29T18:00:00.000Z');
const SIZE = 122_517_889;

function offer(patch: Partial<Offer> = {}): Offer {
  return {
    id: 'sha256:offer',
    attestationId: 'sha256:claim',
    requesterKey: 'ed25519:aa',
    visibility: 'public',
    sizeBytes: SIZE,
    days: 30,
    seedersMin: 1,
    seedersMax: 1,
    priceUsdPerGibMonth: '8.763960',
    budgetUsd: '1.000001',
    spentUsd: '0.008333',
    feeUsd: '0.010001',
    proofEveryHours: 6,
    trackers: [],
    status: 'active',
    startsAt: '2026-12-29T16:55:00.000Z',
    expiresAt: '2027-01-29T02:42:47.000Z',
    createdAt: '2026-12-29T02:42:47.000Z',
    ...patch,
  };
}

function claim(patch: Partial<Attestation> = {}): Attestation {
  return { status: 'honoured', claimWindowEndsAt: null, ...patch } as Attestation;
}

function lease(patch: Partial<Lease> = {}): Lease {
  return {
    id: 'sha256:lease',
    offerId: 'sha256:offer',
    seederKey: 'ed25519:bb',
    slot: 1,
    priceUsdPerGibMonth: '8.763960',
    lane: 'h2b',
    earnedUsd: '0.008333',
    periodsProven: 1,
    periodsFailed: 0,
    status: 'proven',
    startsAt: '2026-12-29T16:55:03.000Z',
    endsAt: '2027-01-29T02:42:47.000Z',
    ...patch,
  };
}

function reading(patch: Partial<HostReading> = {}): HostReading {
  return { status: 'seeding', peers: 6, progress: 100, uploadedBytes: 18_658, at: '2026-12-29T17:55:00.000Z', ...patch };
}

function houseRow(patch: Partial<HouseLease> = {}): HouseLease {
  return {
    leaseId: 'sha256:lease',
    offerId: 'sha256:offer',
    hostId: 'host-vienna',
    infohash: '7abd242bcc039e5fdb4d042d664bd35acf980820',
    seedTimeSeconds: 2_713_666,
    measuredBytes: SIZE,
    lastPeriod: 0,
    status: 'held',
    releaseReason: null,
    createdAt: '2026-12-29T16:55:08.000Z',
    seen: reading(),
    ...patch,
  };
}

const PROOF: ProofRow = { leaseId: 'sha256:lease', period: 0, passed: true, detail: `seeding ${SIZE} bytes to 6 peers`, at: '2026-12-29T16:55:18.000Z' };

function input(patch: Partial<OfferStatsInput> = {}): OfferStatsInput {
  return {
    offer: offer(),
    attestation: claim(),
    leases: [lease()],
    proofs: [PROOF],
    houseRows: [houseRow()],
    regions: new Map([['host-vienna', 'Vienna, AT']]),
    ...patch,
  };
}

describe('the stats of a paid seed', () => {
  it('says it is seeding, with the live figures, the checks, the money and the time left', () => {
    const stats = buildOfferStats(input(), NOW);
    expect(stats).toMatchObject({
      state: 'seeded',
      headline: 'Seeding now',
      seedingNow: true,
      sentence: '1 seedbox is seeding this torrent, paid for until 29 Jan 2027.',
      seeders: { proven: 1, fetching: 0, wantedMin: 1, wantedMax: 1 },
      live: { peers: 6, uploadedBytes: 18_658, at: '2026-12-29T17:55:00.000Z' },
      size: { declaredBytes: SIZE, heldBytes: SIZE },
      money: { budgetUsd: 1.000001, paidOutUsd: 0.008333, paidOutPercent: 1 },
      time: { days: 30, seedingSince: '2026-12-29T16:55:03.000Z', daysLeft: 31 },
    });
    expect(stats.money.leftUsd).toBeCloseTo(0.991668, 6);
    expect(stats.checks).toMatchObject({ everyHours: 6, passed: 1, failed: 0, passRate: 100, last: PROOF, dueNow: false });
    // Period 0 has its verdict; the next one falls due six hours after the lease began.
    expect(stats.checks.nextAt).toBe('2026-12-29T22:55:03.000Z');
    expect(stats.seederList).toEqual([
      expect.objectContaining({ where: 'Vienna, AT', status: 'proven', checksPassed: 1, checksFailed: 0, earnedUsd: 0.008333, heldBytes: SIZE, readingStale: false }),
    ]);
  });

  it('does not say "seeding now" when the seedbox was just read and is not seeding', () => {
    const paused = buildOfferStats(input({ houseRows: [houseRow({ seen: reading({ status: 'paused', peers: 0 }) })] }), NOW);
    expect(paused).toMatchObject({ state: 'seeded', seedingNow: false, headline: 'Held, not seeding right now' });
    expect(paused.sentence).toContain('reported them as paused');

    const gone = buildOfferStats(input({ houseRows: [houseRow({ seen: reading({ status: 'missing', peers: 0, progress: 0, uploadedBytes: null }) })] }), NOW);
    expect(gone.seedingNow).toBe(false);
    expect(gone.sentence).toContain('no longer lists the torrent');
  });

  it('shows an old reading beside its seeder and keeps it out of the live figures', () => {
    const stats = buildOfferStats(input({ houseRows: [houseRow({ seen: reading({ at: '2026-12-29T17:00:00.000Z' }) })] }), NOW);
    expect(stats.live).toBeNull();
    expect(stats.seederList[0]).toMatchObject({ readingStale: true });
    // The last verdict still stands, so the lease counts as seeding until a check says otherwise.
    expect(stats).toMatchObject({ state: 'seeded', seedingNow: true });
  });

  it('counts a seeder we do not run without a reading, and says who it is not', () => {
    const stats = buildOfferStats(input({ houseRows: [] }), NOW);
    expect(stats.seederList[0]).toMatchObject({ where: null, reading: null, heldBytes: null });
    expect(stats).toMatchObject({ live: null, seedingNow: true, size: { heldBytes: null } });
  });

  it('says a check is due when the current period has no verdict yet', () => {
    const later = new Date(Date.parse('2026-12-29T16:55:03.000Z') + 6 * HOUR + 60_000);
    const stats = buildOfferStats(input({ houseRows: [houseRow({ seen: reading({ at: later.toISOString() }) })] }), later);
    expect(stats.checks).toMatchObject({ dueNow: true, nextAt: null });
  });

  it('counts failed checks into the pass rate', () => {
    const failed: ProofRow = { leaseId: 'sha256:lease', period: 1, passed: false, detail: 'the host did not answer in the first half of the period', at: '2026-12-29T23:10:00.000Z' };
    const stats = buildOfferStats(input({ leases: [lease({ periodsProven: 3, periodsFailed: 1 })], proofs: [PROOF, failed] }), NOW);
    expect(stats.checks).toMatchObject({ passed: 3, failed: 1, passRate: 75, last: failed });
    expect(stats.history.map((proof) => proof.period)).toEqual([1, 0]);
  });

  it('words every state before and after seeding', () => {
    const none = { leases: [], proofs: [], houseRows: [] };
    expect(buildOfferStats(input({ ...none, offer: offer({ status: 'unpaid', spentUsd: '0.000000' }) }), NOW)).toMatchObject({
      state: 'unpaid',
      headline: 'Not paid',
      seedingNow: false,
      checks: { passRate: null, last: null, nextAt: null, dueNow: false },
      time: { seedingSince: null },
    });
    const waiting = buildOfferStats(
      input({ ...none, offer: offer({ status: 'pending' }), attestation: claim({ status: 'claimed', claimWindowEndsAt: '2026-12-30T02:42:47.000Z' }) }),
      NOW
    );
    expect(waiting).toMatchObject({ state: 'waiting', headline: 'Paid, waiting' });
    expect(waiting.sentence).toBe('Paid. Seeding starts when the notice window ends, 30 Dec 2026, 02:42 UTC.');

    expect(buildOfferStats(input({ ...none, offer: offer({ status: 'pending' }) }), NOW)).toMatchObject({
      state: 'listed',
      headline: 'Not seeding yet',
      sentence: 'Paid. A seedbox picks it up within a few minutes.',
    });
    const fetching = buildOfferStats(
      input({ leases: [lease({ status: 'fetching', periodsProven: 0, earnedUsd: '0.000000' })], proofs: [], houseRows: [houseRow({ measuredBytes: null, seen: reading({ status: 'downloading', progress: 40, peers: 3, uploadedBytes: null }) })] }),
      NOW
    );
    expect(fetching).toMatchObject({ state: 'listed', sentence: 'Paid. A seedbox has taken it and is fetching it.', seedingNow: false, live: { peers: 3, uploadedBytes: null } });

    expect(buildOfferStats(input({ offer: offer({ status: 'settled' }), leases: [lease({ status: 'ended' })] }), NOW)).toMatchObject({ state: 'ended', headline: 'Ended', seedingNow: false, live: null });
    expect(buildOfferStats(input({ attestation: claim({ status: 'voided' }), leases: [lease({ status: 'voided' })] }), NOW)).toMatchObject({ state: 'voided', headline: 'Voided', seedingNow: false });
  });
});

describe('how the figures are written', () => {
  it('writes sizes in the units the price uses', () => {
    expect(formatBytes(512)).toBe('512 bytes');
    expect(formatBytes(18_658)).toBe('18.2 KiB');
    expect(formatBytes(SIZE)).toBe('117 MiB');
    expect(formatBytes(2 * 1024 ** 3)).toBe('2.0 GiB');
    expect(formatBytes(-1)).toBe('');
  });

  it('writes times in UTC and says so', () => {
    expect(formatUtc('2026-12-29T16:55:18.713Z')).toBe('29 Dec 2026, 16:55 UTC');
    expect(formatUtc('2027-01-29T02:42:47.341Z', false)).toBe('29 Jan 2027');
    expect(formatUtc(null)).toBe('');
    expect(formatUtc('not a date')).toBe('');
  });

  it('writes how long ago', () => {
    expect(ago('2026-12-29T17:59:30.000Z', NOW)).toBe('just now');
    expect(ago('2026-12-29T17:55:00.000Z', NOW)).toBe('5 minutes ago');
    expect(ago('2026-12-29T12:00:00.000Z', NOW)).toBe('6 hours ago');
    expect(ago('2026-12-26T18:00:00.000Z', NOW)).toBe('3 days ago');
  });

  it('turns a verdict into a sentence a person reads', () => {
    expect(verdictText(PROOF)).toBe('seeding all 117 MiB to 6 peers');
    expect(verdictText({ passed: true, detail: 'seeding 1024 bytes to 1 peers' })).toBe('seeding all 1.0 KiB to 1 peer');
    expect(verdictText({ passed: false, detail: 'the download failed on the host' })).toBe('the download failed on the host');
    expect(verdictText({ passed: true, detail: null })).toBe('passed');
    expect(verdictText({ passed: false, detail: 'x'.repeat(500) })).toHaveLength(200);
  });
});
