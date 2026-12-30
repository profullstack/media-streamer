/**
 * "Seeded by BitTorrented": torrents one of our own seedboxes holds because
 * somebody uploaded the files here.
 *
 * Anthony, 2026-12-29, after making a torrent from his own music and seeding it
 * on the pool: "when we create a torrent we should add to our index too and
 * promote or allow filtering by 'seeded here'". Two ways a torrent's files
 * reach our boxes by upload, and both end here:
 *
 *   - an admin seeds their own files on the pool (src/lib/seedbox/own-seed.ts);
 *   - a member pays for a request on /swarm and uploads the files
 *     (src/lib/openswarm/uploads), which the house only takes under an open
 *     licence or in the public domain, with a signed, public claim.
 *
 * What does NOT come here: a member's upload to their own box. That copy is on
 * their machine, not ours, so "seeded by BitTorrented" would not be true of
 * it, and what sits on a member's own box is not ours to list.
 *
 * Indexing needs no swarm. The .torrent in hand says everything the index
 * stores (name, size, files, piece length), so the row is written `ready` at
 * once instead of waiting for a metadata fetch that, for a torrent this new,
 * has nobody to fetch from.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { magnetFor, readTorrent, torrentFileList } from '@/lib/seedbox/torrent-file';
import { createServerClient } from '@/lib/supabase';
import { ingestMagnet, storeTorrentFiles, updateTorrentMetadata, updateTorrentStatus, type TorrentFileInfo } from './ingestion';

/** bt_torrents.seeded_here_at is newer than the generated types. */
function db(): SupabaseClient {
  return createServerClient() as unknown as SupabaseClient;
}

export interface SeededTorrent {
  id: string;
  infohash: string;
  name: string;
  totalBytes: number;
  fileCount: number;
  magnet: string;
  seededSince: string;
}

/** Where each file's bytes sit among the pieces, as the index stores it. */
export function pieceSpans(files: { path: string; length: number }[], pieceLength: number): TorrentFileInfo[] {
  let offset = 0;
  return files.map((file) => {
    const pieceStart = Math.floor(offset / pieceLength);
    // An empty file has no last byte; it sits where the next one starts.
    const pieceEnd = file.length > 0 ? Math.floor((offset + file.length - 1) / pieceLength) : pieceStart;
    offset += file.length;
    return { path: file.path, length: file.length, pieceStart, pieceEnd };
  });
}

export interface IndexDeps {
  ingest: typeof ingestMagnet;
  storeFiles: typeof storeTorrentFiles;
  setMetadata: typeof updateTorrentMetadata;
  setStatus: typeof updateTorrentStatus;
  /** How many file rows the index already has for this torrent. */
  countFiles(torrentId: string): Promise<number>;
  /** Stamp the row as seeded here, once: the first time stands. */
  markSeeded(torrentId: string, at: Date): Promise<void>;
  now(): Date;
}

const realDeps: IndexDeps = {
  ingest: ingestMagnet,
  storeFiles: storeTorrentFiles,
  setMetadata: updateTorrentMetadata,
  setStatus: updateTorrentStatus,
  async countFiles(torrentId) {
    const { count, error } = await db().from('bt_torrent_files').select('id', { count: 'exact', head: true }).eq('torrent_id', torrentId);
    if (error) throw new Error(error.message);
    return count ?? 0;
  },
  async markSeeded(torrentId, at) {
    const { error } = await db().from('bt_torrents').update({ seeded_here_at: at.toISOString() }).eq('id', torrentId).is('seeded_here_at', null);
    if (error) throw new Error(error.message);
  },
  now: () => new Date(),
};

/**
 * Put a torrent our seedboxes hold into the index and mark it seeded here.
 * Safe to call again for the same torrent: an existing row keeps its files and
 * its first "seeded since", and only a row that never got its files is filled in.
 */
export async function indexSeededTorrent(
  input: { torrentBase64: string; accountId: string | null },
  deps: IndexDeps = realDeps
): Promise<{ torrentId: string; infohash: string; created: boolean }> {
  const bytes = Buffer.from(input.torrentBase64, 'base64');
  const summary = readTorrent(bytes);
  const listing = summary ? torrentFileList(bytes) : null;
  if (!summary || !listing) throw new Error('that .torrent could not be read');

  const ingested = await deps.ingest(magnetFor(summary), input.accountId);
  if (!ingested.success || !ingested.torrentId) throw new Error(ingested.error ?? 'the torrent could not be added to the index');
  const torrentId = ingested.torrentId;

  // A row from an earlier magnet paste may be sitting there with no files at all.
  if ((await deps.countFiles(torrentId)) === 0) {
    const stored = await deps.storeFiles(torrentId, pieceSpans(listing.files, listing.pieceLength));
    if (!stored.success) throw new Error(stored.error ?? 'the file list could not be stored');
    await deps.setMetadata(torrentId, { totalSize: listing.totalBytes, fileCount: listing.files.length, pieceLength: listing.pieceLength });
    await deps.setStatus(torrentId, 'ready');
  }
  await deps.markSeeded(torrentId, deps.now());
  return { torrentId, infohash: summary.infoHash, created: !ingested.isDuplicate };
}

/** What our seedboxes hold by upload, newest first. `offset` skips that many, for the page after. */
export async function listSeededHere(limit = 100, offset = 0): Promise<SeededTorrent[]> {
  const size = Math.max(1, Math.min(200, Math.floor(limit) || 100));
  const from = Math.max(0, Math.floor(offset) || 0);
  const { data, error } = await db()
    .from('bt_torrents')
    .select('id, infohash, name, total_size, file_count, magnet_uri, seeded_here_at')
    .not('seeded_here_at', 'is', null)
    .order('seeded_here_at', { ascending: false })
    .order('id')
    .range(from, from + size - 1);
  if (error) throw new Error(error.message);
  return ((data ?? []) as Record<string, unknown>[]).map((row) => ({
    id: String(row.id),
    infohash: String(row.infohash),
    name: String(row.name ?? ''),
    totalBytes: Number(row.total_size ?? 0),
    fileCount: Number(row.file_count ?? 0),
    magnet: String(row.magnet_uri ?? ''),
    seededSince: String(row.seeded_here_at),
  }));
}
