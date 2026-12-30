/**
 * /free-music/seed: get paid to seed our own music. Public, no account.
 * What it promises is read from music_seed_settings, so it never says "paid"
 * while the money is switched off (src/lib/own-music/seeders).
 */
import type { Metadata } from 'next';
import Link from 'next/link';
import { MainLayout } from '@/components/layout';
import { formatBytes } from '@/lib/openswarm/stats';
import { MUSIC_LICENSE } from '@/lib/own-music/license';
import { byArtist, listMusic, musicTotals } from '@/lib/own-music';
import { seedingNow, seedSettings } from '@/lib/own-music/seeders';
import { monthlyKeptUsd, PASS_MONTHS, PASS_RATIO, paying, poolPrice } from '@/lib/own-music/seeders/rules';
import { SeedForm, type SeedChoice } from './seed-form';

export const dynamic = 'force-dynamic';

const DESCRIPTION =
  'Seed albums by our own AI-made bands from the torrent client you already use. We own the copyright. No account needed.';

/** The title follows the money switch: it never says "cash" while nothing is paid. */
export async function generateMetadata(): Promise<Metadata> {
  const pays = await seedSettings().then(paying, () => false);
  const title = pays ? 'Earn cash for seeding AI music' : 'Seed our AI music';
  return {
    title,
    description: DESCRIPTION,
    alternates: { canonical: '/free-music/seed' },
    openGraph: { title, description: DESCRIPTION, url: '/free-music/seed' },
  };
}

export default async function SeedMusicPage(): Promise<React.ReactElement> {
  const loaded = await Promise.all([listMusic(), seedSettings(), seedingNow()]).catch(() => null);
  if (!loaded) {
    return (
      <MainLayout>
        <p className="mx-auto max-w-3xl text-status-error">This page could not be read just now. Try again in a minute.</p>
      </MainLayout>
    );
  }
  const [torrents, settings, now] = loaded;
  const pays = paying(settings);
  const totals = musicTotals(torrents);
  const full = torrents.filter((torrent) => torrent.kind === 'discography');
  const everything = full.reduce((sum, torrent) => sum + torrent.sizeBytes, 0);
  // What the next person to seed everything would get, with themselves counted in.
  const kept = monthlyKeptUsd(1, {
    ...settings,
    catalogueUsd: poolPrice(settings, now.shares + 1),
  });
  const most = monthlyKeptUsd(1, settings);
  const choices: SeedChoice[] = byArtist(full).map((entry) => ({
    artist: entry.artist,
    genre: entry.genre,
    bytes: entry.discography?.sizeBytes ?? 0,
    infohash: entry.discography?.infohash ?? '',
  }));

  return (
    <MainLayout>
      <div className="mx-auto max-w-3xl space-y-6">
        <header>
          <h1 className="text-3xl font-bold text-text-primary">{pays ? 'Earn cash for seeding our AI music' : 'Seed our AI music'}</h1>
          <p className="mt-2 text-text-secondary">
            {totals.artists} bands we made with AI, {totals.songs} songs, and we own the copyright. Load them in the torrent client you
            already use
            {pays ? ' and we pay you in USDC for the time you seed' : ''}. No account needed.
          </p>
        </header>

        {pays ? (
          <dl className="grid gap-4 rounded-lg border border-accent-primary/40 bg-accent-primary/5 p-4 sm:grid-cols-3">
            <div>
              <dt className="text-xs text-text-muted">Seed everything</dt>
              <dd className="font-semibold text-text-primary">Up to ${most.toFixed(2)} a month</dd>
            </div>
            <div>
              <dt className="text-xs text-text-muted">Space it takes</dt>
              <dd className="font-semibold text-text-primary">{formatBytes(everything)}</dd>
            </div>
            <div>
              <dt className="text-xs text-text-muted">Seeding now</dt>
              <dd className="font-semibold text-text-primary">
                {now.seeders} {now.seeders === 1 ? 'person' : 'people'}, so about ${kept.toFixed(2)} for you
              </dd>
            </div>
          </dl>
        ) : (
          <p className="rounded-lg border border-border-subtle bg-bg-secondary p-4 text-text-secondary">
            Paid seeding is not open yet, so nothing is earned today. You can already sign up and have your client checked.
          </p>
        )}

        {pays && settings.passOffer ? (
          <p className="rounded-lg border border-border-subtle bg-bg-secondary p-4 text-text-secondary">
            Seed the whole catalogue for a year and get our $29{' '}
            <a href="https://nixamp.com/license?kind=catalog" className="text-accent-primary hover:underline">
              Catalog pass
            </a>{' '}
            free, plus a share of the ${settings.monthlyCapUsd.toFixed(0)} monthly pool. The year is {PASS_MONTHS} months from your first
            passed check, with all {full.length} discographies loaded and at least {PASS_RATIO * 100}% of checks passed. You never have to
            buy a pass to seed.
          </p>
        ) : null}

        <SeedForm
          choices={choices}
          everythingBytes={everything}
          keptUsd={pays ? kept : 0}
          minPayoutUsd={settings.minPayoutUsd}
          pays={pays}
        />

        <section className="space-y-2 text-sm text-text-secondary">
          <h2 className="text-lg font-semibold text-text-primary">How it works</h2>
          <ul className="list-disc space-y-1 pl-5">
            <li>A few times a day, at no fixed time, we connect to your client and ask for a random piece of a few of your torrents.</li>
            <li>You earn for the time between two checks, in proportion to how many of those pieces arrive and are correct.</li>
            <li>
              Your client needs an open port and has to allow unencrypted connections as well as encrypted ones (in qBittorrent: Encryption
              mode, Allow encryption).
            </li>
            {pays ? (
              <li>
                This is pocket money, not income. There is one pool of ${settings.monthlyCapUsd.toFixed(2)} a month for everybody who seeds,
                and we keep {settings.feeBps / 100}% of it. The more people seed, the smaller each part. Seed fewer bands and you get less.
              </li>
            ) : null}
            <li>One paid seeder per IP address, two per wallet. Our own servers are never paid.</li>
            <li>
              A balance of ${settings.minPayoutUsd.toFixed(2)} or more is paid out in USDC, and a smaller one carries over to the next
              month. Payouts are released by a person, so allow a few days.
            </li>
          </ul>
          <p>
            Just want the music?{' '}
            <Link href="/free-music" className="text-accent-primary hover:underline">
              Free music torrents
            </Link>
          </p>
        </section>

        <section className="text-sm text-text-muted">
          <h2 className="mb-1 font-semibold text-text-secondary">License</h2>
          <p>
            {MUSIC_LICENSE.text}{' '}
            <a href={MUSIC_LICENSE.commercialUrl} className="text-accent-primary hover:underline">
              License a song for a project
            </a>
          </p>
        </section>
      </div>
    </MainLayout>
  );
}
