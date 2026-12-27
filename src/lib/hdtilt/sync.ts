/**
 * Pull a connected user's hdtilt library and mirror each entry as a bittorrented
 * IPTV playlist, so the channels show on /live-tv and stream through the
 * existing /api/iptv-proxy.
 *
 * Refreshes the access token when it lapses (grant_type=refresh_token). Dedupes
 * by the stored hdtilt id (then name) so a re-sync updates the same row instead
 * of piling up copies; one bad line is skipped and does not stop the rest.
 */

import {
  hdtiltConfig,
  fetchLibrary,
  refreshAccess,
  hdtiltSourceToUrl,
  expiryFrom,
  HdtiltExpiredError,
  type HdtiltLibrary,
} from './connect';
import {
  getHdtiltAccount,
  updateHdtiltTokens,
  markHdtiltSynced,
} from './accounts';
import { listUserPlaylists, upsertHdtiltPlaylist } from '@/lib/iptv/playlists-repo';

export interface PullResult {
  imported: number;
  total: number;
}

export async function pullHdtiltLibrary(userId: string): Promise<PullResult> {
  const cfg = hdtiltConfig();
  if (!cfg) throw new Error('hdtilt connect is off');

  const acct = await getHdtiltAccount(userId);
  if (!acct) throw new Error('hdtilt is not connected');

  let access = acct.accessToken;
  const refresh = acct.refreshToken;

  // Proactively refresh if we know the token has lapsed and we can.
  const lapsed = typeof acct.expiresAt === 'number' && Date.now() >= acct.expiresAt;
  if (lapsed && refresh) {
    const t = await refreshAccess(cfg, refresh);
    access = t.access_token;
    await updateHdtiltTokens({
      userId,
      accessToken: access,
      refreshToken: t.refresh_token ?? refresh,
      expiresAt: expiryFrom(t.expires_in),
    });
  }

  let lib: HdtiltLibrary;
  try {
    lib = await fetchLibrary(cfg, access);
  } catch (err) {
    // Reactive refresh on a 401 if the proactive check missed.
    if (err instanceof HdtiltExpiredError && refresh) {
      const t = await refreshAccess(cfg, refresh);
      access = t.access_token;
      await updateHdtiltTokens({
        userId,
        accessToken: access,
        refreshToken: t.refresh_token ?? refresh,
        expiresAt: expiryFrom(t.expires_in),
      });
      lib = await fetchLibrary(cfg, access);
    } else {
      throw err;
    }
  }

  const playlists = Array.isArray(lib?.data?.playlists) ? lib.data!.playlists! : [];
  const existing = await listUserPlaylists(userId);

  let imported = 0;
  for (const p of playlists) {
    const url = hdtiltSourceToUrl(p.source);
    if (!url) continue;
    const name = String(p.name || 'hdtilt').slice(0, 120);
    const hdtiltId = p.id !== undefined && p.id !== null ? String(p.id) : null;
    try {
      await upsertHdtiltPlaylist({ userId, hdtiltId, name, m3uUrl: url, existing });
      imported++;
    } catch {
      // One dead line does not stop the rest.
    }
  }

  const version = lib?.version !== undefined && lib.version !== null ? String(lib.version) : null;
  await markHdtiltSynced({ userId, libraryVersion: version });
  return { imported, total: playlists.length };
}
