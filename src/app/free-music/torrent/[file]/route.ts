/**
 * @route GET /free-music/torrent/<infohash>.torrent: the .torrent of one of our own releases.
 * Public. Anything that is not in own_music_torrents is a 404.
 */
import { musicTorrentFile } from '@/lib/own-music';

export const dynamic = 'force-dynamic';

export async function GET(_request: Request, { params }: { params: Promise<{ file: string }> }): Promise<Response> {
  const match = /^([0-9a-f]{40})\.torrent$/i.exec((await params).file);
  const found = match?.[1] ? await musicTorrentFile(match[1].toLowerCase()).catch(() => null) : null;
  if (!found) return new Response('Not found', { status: 404 });
  const ascii = found.name.normalize('NFKD').replace(/[^\x20-\x7e]|["\\]/g, '');
  return new Response(new Uint8Array(found.bytes), {
    headers: {
      'content-type': 'application/x-bittorrent',
      'content-disposition': `attachment; filename="${ascii || 'music'}.torrent"; filename*=UTF-8''${encodeURIComponent(found.name)}.torrent`,
      'cache-control': 'public, max-age=86400',
    },
  });
}
