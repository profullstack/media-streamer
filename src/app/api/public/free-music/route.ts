/**
 * @route GET /api/public/free-music: every torrent of our own music, with infohash and magnet.
 * Public, so a seeder can take the whole list with one request.
 */
import { NextResponse } from 'next/server';
import { listMusic, musicTotals } from '@/lib/own-music';

export const dynamic = 'force-dynamic';

export async function GET(): Promise<NextResponse> {
  try {
    const torrents = await listMusic();
    return NextResponse.json({ totals: musicTotals(torrents), torrents }, { headers: { 'cache-control': 'public, max-age=300' } });
  } catch (error) {
    console.error('[free-music]', error instanceof Error ? error.message : error);
    return NextResponse.json({ error: 'The list could not be read just now' }, { status: 500 });
  }
}
