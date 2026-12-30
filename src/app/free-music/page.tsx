/**
 * /free-music: our own bands, every album and discography as a torrent.
 *
 * Public, unlike the rest of the site: we own all of it (src/lib/own-music).
 */
import type { Metadata } from 'next';
import Link from 'next/link';
import { MainLayout } from '@/components/layout';
import { CopyMagnetButton } from '@/components/torrents/copy-magnet-button';
import { formatBytes } from '@/lib/openswarm/stats';
import { MUSIC_LICENSE } from '@/lib/own-music/license';
import { ARTISTS_PER_PAGE, byArtist, listMusic, musicTotals, searchArtists, type MusicTorrent } from '@/lib/own-music';
import { seedSettings } from '@/lib/own-music/seeders';
import { paying } from '@/lib/own-music/seeders/rules';

export const dynamic = 'force-dynamic';

const TITLE = 'Free music torrents | BitTorrented';
const DESCRIPTION =
  'Albums and discographies from our own AI-made bands, free to download and share over BitTorrent. We own the copyright.';

export const metadata: Metadata = {
  title: TITLE,
  description: DESCRIPTION,
  alternates: { canonical: '/free-music' },
  openGraph: { title: TITLE, description: DESCRIPTION, url: '/free-music' },
};

function TorrentRow({ torrent }: { torrent: MusicTorrent }): React.ReactElement {
  return (
    <li className="border-t border-border-subtle py-3">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h3 className="min-w-0 break-words text-sm font-medium text-text-primary">
          {torrent.kind === 'discography' ? 'Full discography' : torrent.album}
          {torrent.year ? <span className="font-normal text-text-muted"> ({torrent.year})</span> : null}
        </h3>
        <span className="text-xs text-text-muted">
          {torrent.songs} {torrent.songs === 1 ? 'song' : 'songs'} · {formatBytes(torrent.sizeBytes)}
        </span>
      </div>
      <p className="mt-1 break-all font-mono text-xs text-text-muted">{torrent.infohash}</p>
      <div className="mt-2 flex flex-wrap items-center gap-4">
        <CopyMagnetButton magnetUri={torrent.magnet} />
        <a href={torrent.magnet} className="text-sm text-accent-primary hover:underline">
          Open magnet
        </a>
        <a href={`/free-music/torrent/${torrent.infohash}.torrent`} className="text-sm text-accent-primary hover:underline">
          Get .torrent
        </a>
      </div>
    </li>
  );
}

export default async function FreeMusicPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<React.ReactElement> {
  const query = await searchParams;
  const one = (value: string | string[] | undefined): string => (Array.isArray(value) ? value[0] : value) ?? '';
  const search = one(query.q).trim().slice(0, 80);

  let torrents: MusicTorrent[] = [];
  let failed = false;
  try {
    torrents = await listMusic();
  } catch {
    failed = true;
  }
  const pays = await seedSettings().then(paying, () => false);
  const totals = musicTotals(torrents);
  const found = searchArtists(byArtist(torrents), search);
  const pages = Math.max(1, Math.ceil(found.length / ARTISTS_PER_PAGE));
  const page = Math.min(pages, Math.max(1, Math.floor(Number(one(query.page))) || 1));
  const shown = found.slice((page - 1) * ARTISTS_PER_PAGE, page * ARTISTS_PER_PAGE);
  const link = (target: number): string => {
    const params = new URLSearchParams();
    if (search) params.set('q', search);
    if (target > 1) params.set('page', String(target));
    return `/free-music${params.size ? `?${params}` : ''}`;
  };

  return (
    <MainLayout>
      <div className="mx-auto max-w-5xl space-y-6">
        <header>
          <h1 className="text-3xl font-bold text-text-primary">Free music torrents</h1>
          <p className="mt-2 max-w-2xl text-text-secondary">
            {totals.artists ? `${totals.artists} bands, ${totals.albums} albums, ${totals.songs} songs. ` : ''}
            We made these bands with AI and own the copyright, so download them, keep them and seed them. No account needed.
          </p>
          <p className="mt-2 text-sm text-text-muted">
            Want to hear them first?{' '}
            <a href="https://nixamp.com/music" className="text-accent-primary hover:underline">
              Listen on nixamp.com/music
            </a>
            . Seeding the lot?{' '}
            <a href="/api/public/free-music" className="text-accent-primary hover:underline">
              Every magnet and infohash as JSON
            </a>
            {totals.bytes ? ` (all the albums are ${formatBytes(totals.bytes)})` : ''}.
          </p>
        </header>

        <p>
          <Link
            href="/free-music/seed"
            className="inline-block rounded-lg border border-accent-primary px-4 py-2 font-medium text-accent-primary hover:bg-accent-primary/10"
          >
            {pays ? 'Get paid to seed these' : 'Help seed these'}
          </Link>
        </p>

        <form action="/free-music" className="flex gap-2" role="search">
          <input
            type="search"
            name="q"
            defaultValue={search}
            aria-label="Search bands, albums or genres"
            placeholder="Band, album or genre"
            className="min-w-0 flex-1 rounded-lg border border-border bg-bg-secondary px-3 py-2 text-text-primary placeholder:text-text-muted"
          />
          <button type="submit" className="rounded-lg bg-accent-primary px-4 py-2 font-medium text-white hover:bg-accent-primary/90">
            Search
          </button>
        </form>

        {failed ? <p className="text-status-error">The list could not be read just now.</p> : null}
        {!failed && !shown.length ? (
          <p className="rounded-lg border border-border-subtle bg-bg-secondary p-6 text-text-muted">
            No band matches that.{' '}
            <Link href="/free-music" className="text-accent-primary hover:underline">
              See them all
            </Link>
          </p>
        ) : null}

        <ul className="grid items-start gap-4 md:grid-cols-2">
          {shown.map((entry) => (
            <li key={entry.artist} className="min-w-0 rounded-lg border border-border-subtle bg-bg-secondary p-4">
              <h2 className="break-words text-lg font-semibold text-text-primary">{entry.artist}</h2>
              <p className="mb-3 text-xs text-text-muted">
                {[entry.genre, `${entry.albums.length} ${entry.albums.length === 1 ? 'album' : 'albums'}`].filter(Boolean).join(' · ')}
              </p>
              <ul>
                {entry.discography ? <TorrentRow torrent={entry.discography} /> : null}
                {entry.albums.map((album) => (
                  <TorrentRow key={album.infohash} torrent={album} />
                ))}
              </ul>
            </li>
          ))}
        </ul>

        {pages > 1 ? (
          <nav aria-label="Pages" className="flex items-center justify-between text-sm">
            {page > 1 ? (
              <Link href={link(page - 1)} className="text-accent-primary hover:underline">
                Previous
              </Link>
            ) : (
              <span />
            )}
            <span className="text-text-muted">
              Page {page} of {pages}
            </span>
            {page < pages ? (
              <Link href={link(page + 1)} className="text-accent-primary hover:underline">
                Next
              </Link>
            ) : (
              <span />
            )}
          </nav>
        ) : null}

        <section id="license" className="text-sm text-text-muted">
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
