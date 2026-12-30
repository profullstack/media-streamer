/**
 * /seeded: what BitTorrented's own seedboxes are seeding.
 *
 * Every torrent here got onto our boxes by upload: the person who made it sent
 * us the files, so there is always at least one seeder, ours, around the clock.
 * That is the difference from a torrent somebody merely listed, and it is what
 * this page is for (Anthony, 2026-12-29: "promote or allow filtering by
 * 'seeded here'"). The rules for what gets on it are in
 * src/lib/torrent-index/seeded-here.ts.
 */
import type { Metadata } from 'next';
import Link from 'next/link';
import { MainLayout } from '@/components/layout';
import { CopyMagnetButton } from '@/components/torrents/copy-magnet-button';
import { formatBytes, formatUtc } from '@/lib/openswarm/stats';
import { listSeededHere, type SeededTorrent } from '@/lib/torrent-index/seeded-here';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Seeded by BitTorrented | BitTorrented',
  description: 'Torrents our own seedboxes hold and seed around the clock, uploaded by the people who made them.',
  alternates: { canonical: '/seeded' },
};

const PER_PAGE = 50;

export default async function SeededPage({ searchParams }: { searchParams: Promise<{ page?: string }> }): Promise<React.ReactElement> {
  const page = Math.max(1, Math.floor(Number((await searchParams).page)) || 1);
  let more = false;
  let torrents: SeededTorrent[] = [];
  let error: string | null = null;
  try {
    const rows = await listSeededHere(PER_PAGE + 1, (page - 1) * PER_PAGE);
    more = rows.length > PER_PAGE;
    torrents = rows.slice(0, PER_PAGE);
  } catch {
    error = 'The list could not be read just now.';
  }

  return (
    <MainLayout>
      <div className="mx-auto max-w-4xl space-y-6">
        <header>
          <h1 className="text-3xl font-bold text-text-primary">Seeded by BitTorrented</h1>
          <p className="mt-2 max-w-2xl text-text-secondary">
            Torrents our own seedboxes hold and seed around the clock. Each one was uploaded here by the person who made it, so
            it always has at least one seeder: ours.
          </p>
          <p className="mt-2 text-sm text-text-muted">
            Have something of your own to share?{' '}
            <Link href="/seedboxes?tab=create" className="text-accent-primary hover:underline">
              Make a torrent from your files
            </Link>{' '}
            or{' '}
            <Link href="/swarm" className="text-accent-primary hover:underline">
              hire a seeder
            </Link>
            .
          </p>
        </header>

        <p className="rounded-lg border border-border-subtle bg-bg-secondary p-4 text-sm text-text-secondary">
          Our own bands, every album and discography:{' '}
          <Link href="/free-music" className="text-accent-primary hover:underline">
            free music torrents
          </Link>
          .
        </p>

        {error ? <p className="text-status-error">{error}</p> : null}

        {torrents.length ? (
          <ul className="space-y-3">
            {torrents.map((torrent) => (
              <li key={torrent.id} className="rounded-lg border border-border-subtle bg-bg-secondary p-4">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <h2 className="min-w-0 break-words font-medium text-text-primary">{torrent.name || 'An unnamed torrent'}</h2>
                  <span className="rounded-full bg-green-500/10 px-2 py-0.5 text-xs font-medium text-green-500">Seeded by BitTorrented</span>
                </div>
                <dl className="mt-2 flex flex-wrap gap-x-5 gap-y-1 text-xs text-text-muted">
                  <div>
                    <dt className="inline">Size: </dt>
                    <dd className="inline text-text-secondary">{formatBytes(torrent.totalBytes)}</dd>
                  </div>
                  <div>
                    <dt className="inline">Files: </dt>
                    <dd className="inline text-text-secondary">{torrent.fileCount}</dd>
                  </div>
                  <div>
                    <dt className="inline">Seeded since: </dt>
                    <dd className="inline text-text-secondary">{formatUtc(torrent.seededSince, false)}</dd>
                  </div>
                </dl>
                <p className="mt-2 break-all text-xs text-text-muted">Infohash: {torrent.infohash}</p>
                <div className="mt-3 flex flex-wrap items-center gap-3">
                  <CopyMagnetButton magnetUri={torrent.magnet || `magnet:?xt=urn:btih:${torrent.infohash}`} />
                  <a
                    href={torrent.magnet || `magnet:?xt=urn:btih:${torrent.infohash}`}
                    className="text-sm text-accent-primary hover:underline"
                  >
                    Open in your torrent client
                  </a>
                </div>
              </li>
            ))}
          </ul>
        ) : error ? null : (
          <p className="rounded-lg border border-border-subtle bg-bg-secondary p-6 text-text-muted">
            Nothing is seeded here yet. The first torrent somebody uploads to our seedboxes shows up on this page.
          </p>
        )}

        {page > 1 || more ? (
          <nav aria-label="Pages" className="flex justify-between text-sm">
            {page > 1 ? (
              <Link href={`/seeded?page=${page - 1}`} className="text-accent-primary hover:underline">
                Newer
              </Link>
            ) : (
              <span />
            )}
            {more ? (
              <Link href={`/seeded?page=${page + 1}`} className="text-accent-primary hover:underline">
                Older
              </Link>
            ) : null}
          </nav>
        ) : null}
      </div>
    </MainLayout>
  );
}
