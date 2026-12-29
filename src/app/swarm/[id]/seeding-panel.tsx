/**
 * The Seeding panel of an offer page (/swarm/[id]): is it being seeded, by
 * whom, since when, and what the last checks found. The figures come from
 * src/lib/openswarm/stats.ts; this only lays them out. No client code: the
 * page is rendered on the server each time it is opened.
 */
import { ago, formatBytes, formatUtc, verdictText, type OfferStats } from '@/lib/openswarm/stats';

const LEASE_WORDS: Record<string, string> = {
  fetching: 'fetching the files',
  proven: 'seeding, checked',
  lapsed: 'failed its checks',
  abandoned: 'gave it up',
  ended: 'ended',
  voided: 'voided',
};

function Stat({ label, value, note }: { label: string; value: string; note?: string }): React.ReactElement {
  return (
    <div>
      <dt className="text-text-muted">{label}</dt>
      <dd className="text-text-primary">{value}</dd>
      {note ? <dd className="text-xs text-text-muted">{note}</dd> : null}
    </div>
  );
}

/** Is it being seeded, by whom, since when, and what did the last checks find (src/lib/openswarm/stats.ts). */
export function SeedingPanel({ stats, now }: { stats: OfferStats; now: Date }): React.ReactElement {
  const { checks, live, money, seeders, size, time } = stats;
  const paid = stats.state !== 'unpaid';
  // A seedbox that was read before and has stopped answering: its figures are unknown, not zero.
  const quiet = stats.seederList.some((seeder) => seeder.readingStale);
  const dot = stats.seedingNow ? 'bg-green-500' : stats.state === 'seeded' ? 'bg-yellow-500' : 'bg-text-muted/50';
  return (
    <section className="rounded-lg border border-border-subtle bg-bg-secondary p-4 text-sm" aria-labelledby="seeding-heading">
      <h2 id="seeding-heading" className="flex items-center gap-2 text-base font-semibold text-text-primary">
        <span aria-hidden="true" className={`inline-block h-2.5 w-2.5 rounded-full ${dot}`} />
        {stats.headline}
      </h2>
      <p className="mt-1 text-text-secondary">{stats.sentence}</p>

      {paid ? (
        <dl className="mt-4 grid grid-cols-2 gap-x-6 gap-y-3 text-text-secondary sm:grid-cols-3">
          <Stat
            label="Seeders"
            value={`${seeders.proven} of ${seeders.wantedMax} wanted`}
            note={seeders.fetching > 0 ? `${seeders.fetching} more fetching the files` : undefined}
          />
          <Stat
            label="Peers connected"
            value={live ? String(live.peers) : quiet ? 'unknown' : 'not read yet'}
            note={
              live
                ? `read ${ago(live.at, now)}, every 5 minutes`
                : quiet
                  ? 'the seedbox has not answered lately'
                  : 'our seedboxes are read every 5 minutes'
            }
          />
          {live && live.uploadedBytes !== null ? (
            <Stat label="Uploaded" value={formatBytes(live.uploadedBytes)} note="since the seedbox last restarted" />
          ) : null}
          <Stat
            label="Data held"
            value={size.heldBytes !== null ? `${formatBytes(size.heldBytes)} of ${formatBytes(size.declaredBytes)}` : 'not measured yet'}
            note={size.heldBytes !== null && size.heldBytes >= size.declaredBytes ? 'the whole torrent' : undefined}
          />
          <Stat label="Seeding since" value={time.seedingSince ? formatUtc(time.seedingSince) : 'not started'} />
          <Stat label="Paid until" value={formatUtc(time.until, false)} note={`${time.daysLeft} days left`} />
          <Stat
            label="Checks passed"
            value={checks.passRate === null ? 'none yet' : `${checks.passed} of ${checks.passed + checks.failed} (${checks.passRate}%)`}
            note={`one every ${checks.everyHours} hours`}
          />
          <Stat
            label="Last check"
            value={checks.last ? `${checks.last.passed ? 'Passed' : 'Failed'} ${ago(checks.last.at, now)}` : 'none yet'}
            note={checks.last ? verdictText(checks.last) : undefined}
          />
          <Stat
            label="Next check"
            value={checks.dueNow ? 'on the next pass' : checks.nextAt ? formatUtc(checks.nextAt) : 'none due'}
            note={checks.dueNow ? 'within 5 minutes' : undefined}
          />
          <Stat
            label="Paid to seeders"
            value={`$${money.paidOutUsd.toFixed(4)} of $${money.budgetUsd.toFixed(2)}`}
            note={`${money.paidOutPercent}% of the budget, only for checks that pass`}
          />
        </dl>
      ) : null}

      {stats.seederList.length ? (
        <div className="mt-5">
          <h3 className="font-medium text-text-primary">Who is seeding it</h3>
          <ul className="mt-2 space-y-2">
            {stats.seederList.map((seeder, index) => (
              <li key={index} className="rounded-md border border-border-subtle p-3 text-text-secondary">
                <p className="text-text-primary">
                  {seeder.where ? `BitTorrented seedbox, ${seeder.where}` : 'A seeder on the market'}
                  <span className="text-text-muted"> · {LEASE_WORDS[seeder.status] ?? seeder.status}</span>
                </p>
                <p className="mt-1 text-xs text-text-muted">
                  Since {formatUtc(seeder.since)} · {seeder.checksPassed} passed, {seeder.checksFailed} failed · earned $
                  {seeder.earnedUsd.toFixed(4)}
                  {seeder.heldBytes !== null ? ` · holds ${formatBytes(seeder.heldBytes)}` : ''}
                </p>
                {seeder.reading ? (
                  <p className={`mt-1 text-xs ${seeder.readingStale ? 'text-yellow-500' : 'text-text-muted'}`}>
                    {seeder.readingStale ? 'Last reached' : 'Read'} {ago(seeder.reading.at, now)}: {seeder.reading.status}
                    {seeder.reading.status === 'missing' ? '' : `, ${seeder.reading.peers} ${seeder.reading.peers === 1 ? 'peer' : 'peers'}`}
                    {seeder.reading.progress < 100 && seeder.reading.status !== 'missing' ? `, ${Math.round(seeder.reading.progress)}% fetched` : ''}
                    {seeder.readingStale ? '. The seedbox has not answered since.' : ''}
                  </p>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {stats.history.length ? (
        <div className="mt-5">
          <h3 className="font-medium text-text-primary">Recent checks</h3>
          <ul className="mt-2 space-y-1 text-xs text-text-secondary">
            {stats.history.slice(0, 10).map((proof) => (
              <li key={`${proof.leaseId}:${proof.period}`} className="flex flex-wrap gap-x-3">
                <span className="text-text-muted">{formatUtc(proof.at)}</span>
                <span className={proof.passed ? 'text-green-500' : 'text-error'}>{proof.passed ? 'passed' : 'failed'}</span>
                <span>{verdictText(proof)}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
