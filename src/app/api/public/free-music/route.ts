/**
 * @route GET /api/public/free-music: every torrent of our own music, with infohash and magnet.
 * Public, so a seeder can take the whole list with one request. `?format=magnets` is one
 * magnet per line, to paste into a client; `&artists=0,4` keeps those places in the band list,
 * `&kind=discography` one copy of everything.
 */
import { NextRequest, NextResponse } from 'next/server';
import { seedSettings } from '@/lib/own-music/seeders';
import { paying } from '@/lib/own-music/seeders/rules';
import { MUSIC_LICENSE } from '@/lib/own-music/license';
import { byArtist, listMusic, musicTotals } from '@/lib/own-music';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest): Promise<NextResponse> {
  try {
    const torrents = await listMusic();
    const query = request.nextUrl.searchParams;
    if (query.get('format') === 'magnets') {
      const places = query.get('artists')?.split(',').map(Number);
      const artists = byArtist(torrents).filter((_, at) => !places || places.includes(at));
      const albums = query.get('kind') !== 'discography';
      const lines = artists
        .flatMap((entry) => [...(albums ? entry.albums : []), ...(entry.discography ? [entry.discography] : [])])
        .map((torrent) => torrent.magnet);
      return new NextResponse(`${lines.join('\n')}\n`, {
        headers: {
          'content-type': 'text/plain; charset=utf-8',
          'cache-control': 'public, max-age=300',
        },
      });
    }
    return NextResponse.json(
      {
        license: MUSIC_LICENSE.id,
        licenseUrl: MUSIC_LICENSE.url,
        commercialLicenseUrl: MUSIC_LICENSE.commercialUrl,
        paidSeeding: { open: await seedSettings().then(paying, () => false), url: '/free-music/seed' },
        totals: musicTotals(torrents),
        torrents,
      },
      { headers: { 'cache-control': 'public, max-age=300' } }
    );
  } catch (error) {
    console.error('[free-music]', error instanceof Error ? error.message : error);
    return NextResponse.json({ error: 'The list could not be read just now' }, { status: 500 });
  }
}
