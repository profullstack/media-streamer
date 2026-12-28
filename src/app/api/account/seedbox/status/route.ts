import { NextRequest, NextResponse } from 'next/server';

import { getCurrentUser } from '@/lib/auth';
import { loadSeedboxForRequest } from '@/lib/seedbox';
import { listOnDiskNames } from '@/lib/seedbox/files';
import { buildAuthHeaders } from '@/lib/seedbox/http-transport';
import { describeFetchError } from '@/lib/seedbox/fetch-error';
import { isLiveTorrent } from '@/lib/seedbox/torlink-reconcile';
import { withVaultErrors } from '@/lib/vault/route';

// Live torlink status for the account's seedbox: what's downloading, queued,
// paused or seeding, with per-torrent progress/speed/peers and upload totals.
// Proxies torlink's authenticated `GET <serve>/status` (keeps the bearer token
// server-side) and normalizes it. torlink's /status returns:
//   { downloads: [{ id=infohash, name, status, progress(0-100), peers, speed }],
//     seeds:     [{ id=infohash, name, status, peers, uploaded }] }
// A finished torrent moves to `seeds` (or shows status "seeding" in downloads).
//
// torlink persists seed records (and restores them on restart) and only marks a
// torrent "missing" after its own stray-detection fires, so deleted torrents can
// linger in /status. We reconcile against the file server's live directory
// listing so the page reflects what's actually on disk, not stale history. See
// {@link isLiveTorrent}.

export const dynamic = 'force-dynamic';

interface TorlinkDownload {
  id?: string;
  name?: string;
  status?: string;
  progress?: number;
  peers?: number;
  speed?: number;
}
interface TorlinkSeed {
  id?: string;
  name?: string;
  status?: string;
  peers?: number;
  uploaded?: number;
}
interface TorlinkStatus {
  downloads?: TorlinkDownload[];
  seeds?: TorlinkSeed[];
}

const NO_STORE = { 'Cache-Control': 'no-store' } as const;

// Both upstream calls run at once, so the route answers within the larger of the
// two. Keep that under the page's own abort (STATUS_CLIENT_TIMEOUT_MS in
// torlink-status.tsx): the server must always get its answer out first.
const STATUS_TIMEOUT_MS = 6000;
const FILES_TIMEOUT_MS = 5000;

async function handleGET(request: NextRequest): Promise<NextResponse> {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
  }

  const config = await loadSeedboxForRequest(user.id, new URL(request.url).searchParams.get('id'));
  // Status is a torlink (HTTP transport) feature; nothing to poll otherwise.
  if (!config?.http) {
    return NextResponse.json({ configured: false }, { status: 200, headers: NO_STORE });
  }

  const url = `${config.http.baseUrl.replace(/\/+$/, '')}/status`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), STATUS_TIMEOUT_MS);
  // Started alongside /status, not after it. Run in series the two waits added
  // up to 14s (8s + 6s) against a page that gives up at 9s, so one slow leg
  // turned an answer the server did have into "Status request timed out" in the
  // browser (2026-12-28). Never rejects: null means "could not tell".
  const onDiskPromise = listOnDiskNames(config.files, fetch, FILES_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      headers: buildAuthHeaders(config.http),
      signal: controller.signal,
      cache: 'no-store',
    });
    if (!res.ok) {
      // 401/403 is the daemon refusing our token, which is a different repair
      // (re-sync the token) from a daemon that is down.
      const rejected = res.status === 401 || res.status === 403;
      return NextResponse.json(
        {
          configured: true,
          reachable: true,
          ...(rejected ? { code: 'token_rejected' } : {}),
          error: rejected
            ? `the seedbox rejected the saved token (${res.status})`
            : `torlink /status returned ${res.status}`,
        },
        { status: 200, headers: NO_STORE }
      );
    }
    const data = (await res.json()) as TorlinkStatus;
    // Ground-truth: what's actually on disk right now (null ⇒ can't tell).
    const onDisk = await onDiskPromise;
    const downloads = (data.downloads ?? [])
      .map((d) => ({
        id: (d.id ?? '').toLowerCase(),
        name: d.name ?? '(unknown)',
        status: d.status ?? 'downloading',
        // torlink reports progress as a percent (0-100); clamp defensively.
        progress: Math.max(0, Math.min(100, typeof d.progress === 'number' ? d.progress : 0)),
        peers: d.peers ?? 0,
        speed: d.speed ?? 0,
      }))
      .filter((d) => isLiveTorrent(d.status, d.name, onDisk));
    const seeds = (data.seeds ?? [])
      .map((s) => ({
        id: (s.id ?? '').toLowerCase(),
        name: s.name ?? '(unknown)',
        status: s.status ?? 'seeding',
        peers: s.peers ?? 0,
        uploaded: s.uploaded ?? 0,
      }))
      .filter((s) => isLiveTorrent(s.status, s.name, onDisk));
    // Raw, UNFILTERED counts straight from torlink, plus anything the
    // reconciliation dropped. Without this the page can only ever show what
    // survived the filter, so "torlink doesn't have it" and "the app hid it"
    // look identical — which is exactly the ambiguity that made a missing
    // torrent impossible to diagnose from the UI.
    const rawDownloads = data.downloads ?? [];
    const rawSeeds = data.seeds ?? [];
    const keptIds = new Set([...downloads, ...seeds].map((t) => t.id));
    const hidden = [...rawDownloads, ...rawSeeds]
      .filter((t) => !keptIds.has((t.id ?? '').toLowerCase()))
      .map((t) => ({ name: t.name ?? '(unknown)', status: t.status ?? '(none)' }));

    return NextResponse.json(
      {
        configured: true,
        reachable: true,
        reconciled: onDisk !== null,
        downloads,
        seeds,
        raw: { downloads: rawDownloads.length, seeds: rawSeeds.length, hidden },
      },
      { status: 200, headers: NO_STORE }
    );
  } catch (error) {
    // Surface the root cause: "ECONNREFUSED — the daemon is down" and
    // "ENOTFOUND — the hostname doesn't resolve" both used to render as the
    // indistinguishable (and unactionable) string "fetch failed".
    return NextResponse.json(
      { configured: true, reachable: false, error: describeFetchError(error) },
      { status: 200, headers: NO_STORE }
    );
  } finally {
    clearTimeout(timer);
  }
}

export const GET = withVaultErrors(handleGET);
