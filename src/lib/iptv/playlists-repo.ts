/**
 * Shared playlist-creation data access for IPTV playlists.
 *
 * This is the single DB code path for turning an M3U/Xtream URL into a row in
 * `iptv_playlists`. Both POST /api/iptv/playlists and the hdtilt library pull
 * go through here so channels populate and stream through /api/iptv-proxy the
 * same way, rather than maintaining a parallel channel store.
 *
 * Channels themselves are not stored: the live channel list is parsed from the
 * playlist's `m3u_url` on demand (see src/lib/iptv and /api/iptv/channels).
 */

import { createServerClient } from '@/lib/supabase';
import type { IptvPlaylist, IptvPlaylistInsert } from '@/lib/supabase/types';

export interface CreatePlaylistInput {
  userId: string;
  name: string;
  m3uUrl: string;
  epgUrl?: string | null;
  /** Marks the row as sourced from a hdtilt library entry (for re-sync dedupe). */
  hdtiltId?: string | null;
}

/**
 * Insert a playlist row and return the Supabase `{ data, error }` result.
 *
 * Mirrors the exact insert POST /api/iptv/playlists performed inline, so the
 * route keeps its existing error handling unchanged.
 */
export async function insertPlaylist(input: CreatePlaylistInput) {
  const supabase = createServerClient();
  const insertData: IptvPlaylistInsert = {
    user_id: input.userId,
    name: input.name,
    m3u_url: input.m3uUrl,
    epg_url: input.epgUrl ?? null,
    is_active: true,
    ...(input.hdtiltId ? { hdtilt_id: input.hdtiltId } : {}),
  };

  return supabase.from('iptv_playlists').insert(insertData).select().single();
}

/** All of a user's playlists, oldest first. Throws on error. */
export async function listUserPlaylists(userId: string): Promise<IptvPlaylist[]> {
  const supabase = createServerClient();
  const { data, error } = await supabase
    .from('iptv_playlists')
    .select('*')
    .eq('user_id', userId)
    .order('created_at', { ascending: true });

  if (error) {
    throw new Error(`Failed to list playlists: ${error.message}`);
  }
  return (data ?? []) as IptvPlaylist[];
}

/**
 * Create or update the playlist mirrored from one hdtilt library entry.
 *
 * Dedupes by the stored `hdtilt_id` first (robust across renames), then falls
 * back to a name match so a re-sync updates the same row instead of piling up
 * copies. Throws on error so the caller can skip one bad line and continue.
 */
export async function upsertHdtiltPlaylist(args: {
  userId: string;
  hdtiltId: string | null;
  name: string;
  m3uUrl: string;
  existing: IptvPlaylist[];
}): Promise<void> {
  const supabase = createServerClient();
  const { userId, hdtiltId, name, m3uUrl, existing } = args;

  const match =
    (hdtiltId ? existing.find((p) => p.hdtilt_id === hdtiltId) : undefined) ??
    existing.find((p) => p.name === name);

  if (match) {
    const { error } = await supabase
      .from('iptv_playlists')
      .update({ name, m3u_url: m3uUrl, hdtilt_id: hdtiltId, is_active: true })
      .eq('id', match.id)
      .eq('user_id', userId);
    if (error) throw new Error(`Failed to update hdtilt playlist: ${error.message}`);
    return;
  }

  const { error } = await insertPlaylist({ userId, name, m3uUrl, hdtiltId });
  if (error) throw new Error(`Failed to insert hdtilt playlist: ${error.message}`);
}
