/**
 * Stats for a paid seed: what the offer's page (/swarm/[id]) says about it.
 *
 * Anthony, 2026-12-29, after paying for a seeder and opening that page: "i paid
 * and its still not seeding from what i can tell", then "add robust stats for
 * paid seeds". The torrent was seeding. The page printed the record's own words
 * ("Status: honoured", "Offer status: active") and nothing a person could check.
 *
 * Everything here is read from what the system already keeps:
 *   - the leases on the offer and what each has earned (the hub),
 *   - one verdict per proof period, with what the host said (openswarm_proofs),
 *   - what each of our seedboxes reported on the last house pass, five minutes
 *     apart (openswarm_house_leases.seen_*, see house/seeder.ts keepSeeding).
 * Nothing is estimated. A figure the system does not have is null and the page
 * leaves it out or says so.
 */
import { supabaseRentalRepo } from '@/lib/seedbox/rental/repository';
import { requestState, type RequestState } from './hire';
import { supabaseHouseRepo, type HostReading, type HouseLease } from './house/repository';
import { listLeasesForOffer, listProofsForLeases, type ProofRow } from './service';
import type { Attestation, Lease, LeaseStatus, Offer } from './types';

/** A reading older than this is shown as old: three missed passes. */
export const READING_STALE_MS = 15 * 60_000;

export interface SeederStats {
  /** Where one of our seedboxes is ("Vienna, AT"), or null for a seeder we do not run. */
  where: string | null;
  status: LeaseStatus;
  since: string;
  checksPassed: number;
  checksFailed: number;
  earnedUsd: number;
  /** Bytes found on the host for this torrent, once measured. */
  heldBytes: number | null;
  /** What the host said on the last pass that could read it. */
  reading: HostReading | null;
  readingStale: boolean;
}

export interface OfferStats {
  state: RequestState;
  /** Two or three words for the top of the panel. */
  headline: string;
  /** The same thing as a sentence. */
  sentence: string;
  /** True only when a seeder is confirmed to be serving the torrent. */
  seedingNow: boolean;
  seeders: { proven: number; fetching: number; wantedMin: number; wantedMax: number };
  /** Summed over the seedboxes read in the last few minutes. Null when none was. */
  live: { peers: number; uploadedBytes: number | null; at: string } | null;
  checks: {
    everyHours: number;
    passed: number;
    failed: number;
    /** Whole percent of checks passed, or null before the first. */
    passRate: number | null;
    last: ProofRow | null;
    /** When the next verdict falls due, or null when it is due on the next pass or nothing is leased. */
    nextAt: string | null;
    dueNow: boolean;
  };
  size: { declaredBytes: number; heldBytes: number | null };
  money: { budgetUsd: number; paidOutUsd: number; leftUsd: number; paidOutPercent: number };
  time: { days: number; seedingSince: string | null; until: string; daysLeft: number };
  seederList: SeederStats[];
  /** The newest verdicts, newest first. */
  history: ProofRow[];
}

export interface OfferStatsInput {
  offer: Offer;
  attestation: Attestation;
  leases: Lease[];
  proofs: ProofRow[];
  houseRows: HouseLease[];
  /** Host id to its region, for our own seedboxes. */
  regions: Map<string, string>;
}

const LIVE_LEASE: LeaseStatus[] = ['fetching', 'proven'];

function number(value: string): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** Bytes in the units the price is quoted in (GiB-months): KiB, MiB, GiB. */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${Math.round(bytes)} bytes`;
  const units = ['KiB', 'MiB', 'GiB', 'TiB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} ${units[unit]}`;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "29 Dec 2026, 16:55 UTC". The page is rendered on the server, so it says the zone. */
export function formatUtc(iso: string | null, withTime = true): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const day = `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()}`;
  if (!withTime) return day;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${day}, ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())} UTC`;
}

/** "just now", "4 minutes ago", "3 hours ago", "2 days ago". */
export function ago(iso: string | null, now: Date): string {
  if (!iso) return '';
  const ms = now.getTime() - Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  if (ms < 90_000) return 'just now';
  const minutes = Math.round(ms / 60_000);
  if (minutes < 90) return `${minutes} minutes ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 36) return `${hours} hours ago`;
  return `${Math.round(hours / 24)} days ago`;
}

/** What a verdict's detail says, in words a person reads: sizes instead of byte counts. */
export function verdictText(proof: Pick<ProofRow, 'passed' | 'detail'>): string {
  const detail = (proof.detail ?? '').slice(0, 200);
  const seeding = /^seeding (\d+) bytes to (\d+) peers$/.exec(detail);
  if (seeding) {
    const peers = Number(seeding[2]);
    return `seeding all ${formatBytes(Number(seeding[1]))} to ${peers} ${peers === 1 ? 'peer' : 'peers'}`;
  }
  if (detail) return detail;
  return proof.passed ? 'passed' : 'failed';
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

export function buildOfferStats(input: OfferStatsInput, now: Date): OfferStats {
  const { offer, attestation, leases, proofs, houseRows, regions } = input;
  const { state, seeders, fetching } = requestState({ offer, attestation, leases: leases.map((lease) => lease.status) }, now);

  const rowByLease = new Map(houseRows.map((row) => [row.leaseId, row]));
  const seederList: SeederStats[] = leases.map((lease) => {
    const row = rowByLease.get(lease.id) ?? null;
    const reading = row?.seen ?? null;
    return {
      where: row ? regions.get(row.hostId) ?? 'One of our seedboxes' : null,
      status: lease.status,
      since: lease.startsAt,
      checksPassed: lease.periodsProven,
      checksFailed: lease.periodsFailed,
      earnedUsd: number(lease.earnedUsd),
      heldBytes: row?.measuredBytes ?? null,
      reading,
      readingStale: reading ? now.getTime() - Date.parse(reading.at) > READING_STALE_MS : false,
    };
  });

  // Live figures: only from leases still running, and only from readings a
  // recent pass took. An old reading is shown beside its seeder, never summed.
  const fresh = seederList.filter((seeder) => LIVE_LEASE.includes(seeder.status) && seeder.reading && !seeder.readingStale);
  const live = fresh.length
    ? {
        peers: fresh.reduce((sum, seeder) => sum + (seeder.reading?.peers ?? 0), 0),
        uploadedBytes: fresh.some((seeder) => seeder.reading?.uploadedBytes != null)
          ? fresh.reduce((sum, seeder) => sum + (seeder.reading?.uploadedBytes ?? 0), 0)
          : null,
        at: fresh.map((seeder) => seeder.reading?.at ?? '').sort().at(-1) ?? '',
      }
    : null;

  const passed = leases.reduce((sum, lease) => sum + lease.periodsProven, 0);
  const failed = leases.reduce((sum, lease) => sum + lease.periodsFailed, 0);
  const history = [...proofs].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));

  // The next verdict: each running lease is judged once per period, counted
  // from its own start. The soonest one is the offer's.
  const everyMs = offer.proofEveryHours * 3_600_000;
  let nextAt: string | null = null;
  let dueNow = false;
  if (everyMs > 0) {
    for (const lease of leases.filter((candidate) => LIVE_LEASE.includes(candidate.status))) {
      const started = Date.parse(lease.startsAt);
      const elapsed = now.getTime() - started;
      if (!Number.isFinite(elapsed) || elapsed < 0) continue;
      const period = Math.floor(elapsed / everyMs);
      if (!proofs.some((proof) => proof.leaseId === lease.id && proof.period >= period)) {
        dueNow = true;
        continue;
      }
      const boundary = new Date(started + (period + 1) * everyMs).toISOString();
      if (!nextAt || boundary < nextAt) nextAt = boundary;
    }
  }
  if (dueNow) nextAt = null;

  const held = seederList.map((seeder) => seeder.heldBytes).filter((bytes): bytes is number => bytes !== null);
  const budgetUsd = number(offer.budgetUsd);
  const paidOutUsd = number(offer.spentUsd);
  const running = leases.filter((lease) => LIVE_LEASE.includes(lease.status));
  const seedingSince = running.map((lease) => lease.startsAt).sort()[0] ?? null;
  const daysLeft = Math.max(0, Math.ceil((Date.parse(offer.expiresAt) - now.getTime()) / 86_400_000));

  // "Seeding now" is a claim, so it needs a witness: a seedbox read in the last
  // few minutes that says so, or, where no reading exists (a seeder we do not
  // run, or the first minutes after a deploy), a lease with a proven period.
  const readSeeding = fresh.some((seeder) => seeder.reading?.status === 'seeding');
  const readOtherwise = fresh.length > 0 && !readSeeding;
  const seedingNow = state === 'seeded' && !readOtherwise;

  const until = formatUtc(offer.expiresAt, false);
  let headline: string;
  let sentence: string;
  switch (state) {
    case 'unpaid':
      headline = 'Not paid';
      sentence = 'Not paid yet. Nothing is seeded until it is.';
      break;
    case 'waiting':
      headline = 'Paid, waiting';
      sentence = `Paid. Seeding starts when the notice window ends, ${formatUtc(attestation.claimWindowEndsAt)}.`;
      break;
    case 'listed':
      headline = 'Not seeding yet';
      sentence = fetching > 0 ? 'Paid. A seedbox has taken it and is fetching it.' : 'Paid. A seedbox picks it up within a few minutes.';
      break;
    case 'seeded':
      if (seedingNow) {
        headline = 'Seeding now';
        sentence = `${plural(seeders, 'seedbox is', 'seedboxes are')} seeding this torrent, paid for until ${until}.`;
      } else {
        const status = fresh.find((seeder) => seeder.reading)?.reading?.status ?? 'stopped';
        headline = 'Held, not seeding right now';
        sentence =
          status === 'missing'
            ? 'The seedbox that holds this lease no longer lists the torrent. The next check will fail unless it comes back.'
            : `The seedbox holds the files but reported them as ${status} on the last pass. It is started again automatically.`;
      }
      break;
    case 'voided':
      headline = 'Voided';
      sentence = 'The claim was voided, and every offer and lease on it with it. Nothing is seeded.';
      break;
    default:
      headline = 'Ended';
      sentence = 'This offer has ended. Nothing is seeded through it any more.';
  }

  return {
    state,
    headline,
    sentence,
    seedingNow,
    seeders: { proven: seeders, fetching, wantedMin: offer.seedersMin, wantedMax: offer.seedersMax },
    live,
    checks: {
      everyHours: offer.proofEveryHours,
      passed,
      failed,
      passRate: passed + failed > 0 ? Math.round((passed / (passed + failed)) * 100) : null,
      last: history[0] ?? null,
      nextAt,
      dueNow,
    },
    size: { declaredBytes: offer.sizeBytes, heldBytes: held.length ? Math.max(...held) : null },
    money: {
      budgetUsd,
      paidOutUsd,
      leftUsd: Math.max(0, budgetUsd - paidOutUsd),
      paidOutPercent: budgetUsd > 0 ? Math.min(100, Math.round((paidOutUsd / budgetUsd) * 100)) : 0,
    },
    time: { days: offer.days, seedingSince, until: offer.expiresAt, daysLeft },
    seederList,
    history,
  };
}

/** Read everything the stats need for one offer. A part that cannot be read is left empty, not fatal. */
export async function loadOfferStats(offer: Offer, attestation: Attestation, now: Date = new Date()): Promise<OfferStats> {
  const leases = await listLeasesForOffer(offer.id).catch(() => [] as Lease[]);
  const [proofs, houseRows, hosts] = await Promise.all([
    listProofsForLeases(leases.map((lease) => lease.id), 20).catch(() => [] as ProofRow[]),
    supabaseHouseRepo.listByOffer(offer.id).catch(() => [] as HouseLease[]),
    supabaseRentalRepo.listHosts().catch(() => []),
  ]);
  const regions = new Map(hosts.map((host) => [host.id, host.region]));
  return buildOfferStats({ offer, attestation, leases, proofs, houseRows, regions }, now);
}
