import { NextRequest, NextResponse } from 'next/server';

import { getCurrentUser } from '@/lib/auth';
import { loadSeedboxForRequest } from '@/lib/seedbox';
import { buildAuthHeaders } from '@/lib/seedbox/http-transport';
import { filesAuthHeaders } from '@/lib/seedbox/files';
import { describeFetchError } from '@/lib/seedbox/fetch-error';
import { withVaultErrors } from '@/lib/vault/route';

// Probe the account's seedbox end to end:
//  - reachable: did the port answer at all? (network error/timeout => firewall
//    or daemon down)
//  - authorized: did the daemon accept the stored bearer token? (401/403 =>
//    token out of sync — re-run the installer to regenerate + resave it)
// This turns "fetch failed" / "401 unauthorized" into a clear per-transport
// readout so nobody has to guess what to put for auth.

export const dynamic = 'force-dynamic';

// Both probes run at once and each gives up at this, so the button always has an
// answer inside the page's own wait. In series at 8s each a box with both ports
// filtered took 16s to say so, which reads as a button that does nothing.
const PROBE_TIMEOUT_MS = 6000;

interface Probe {
  url: string;
  reachable: boolean;
  authorized: boolean;
  status?: number;
  error?: string;
}

function classify(status: number): { reachable: boolean; authorized: boolean } {
  // Any HTTP response means the port is open. 401/403 means reachable but the
  // token was rejected. Everything else (200, 400 bad-magnet, 404…) means the
  // token was accepted.
  return { reachable: true, authorized: status !== 401 && status !== 403 };
}

async function probe(
  url: string,
  init: RequestInit
): Promise<Omit<Probe, 'url'>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    const res = await fetch(url, { ...init, signal: controller.signal, cache: 'no-store' });
    return { ...classify(res.status), status: res.status };
  } catch (error) {
    return {
      reachable: false,
      authorized: false,
      // Unwraps undici's cause chain, so "fetch failed" becomes e.g.
      // "ECONNREFUSED — nothing is listening on that port…".
      error: describeFetchError(error, 'timed out (port blocked by a firewall, or daemon down)'),
    };
  } finally {
    clearTimeout(timer);
  }
}

// A locked key vault (the box's token and SSH key are sealed in it) is a 423
// "unlock to resume", not a 500 that reads as a lost connection (2026-12-02).
async function handleGET(request: NextRequest): Promise<NextResponse> {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
  }

  const config = await loadSeedboxForRequest(user.id, new URL(request.url).searchParams.get('id'));

  // Send path: POST the add endpoint with the token but an EMPTY magnet — the
  // daemon rejects the body (400) if the token is good, or 401 if it isn't.
  // No torrent is added.
  const probeHttp = async (): Promise<Probe | undefined> => {
    if (!config?.http) return undefined;
    const http = config.http;
    const url = `${http.baseUrl}${http.addPath.startsWith('/') ? '' : '/'}${http.addPath}`;
    return {
      url,
      ...(await probe(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          ...buildAuthHeaders(http),
        },
        body: JSON.stringify({ [http.magnetField]: '' }),
      })),
    };
  };

  // Play path: GET the file-server root with the configured auth.
  const probeFiles = async (): Promise<Probe | undefined> => {
    if (!config?.files) return undefined;
    const files = config.files;
    const url = `${files.baseUrl.replace(/\/+$/, '')}/`;
    return { url, ...(await probe(url, { method: 'GET', headers: filesAuthHeaders(files) })) };
  };

  const [http, files] = await Promise.all([probeHttp(), probeFiles()]);
  const result: { http?: Probe; files?: Probe } = {};
  if (http) result.http = http;
  if (files) result.files = files;

  return NextResponse.json(result, { headers: { 'Cache-Control': 'no-store' } });
}

export const GET = withVaultErrors(handleGET);
