import { NextRequest, NextResponse } from 'next/server';

import { getCurrentUser } from '@/lib/auth';
import { castClaimsFrom } from '@/lib/cast/token';
import { loadAllSeedboxes, type SeedboxFilesConfig } from '@/lib/seedbox';
import { streamSeedboxFile } from '@/lib/seedbox/stream';
import { withVaultErrors } from '@/lib/vault/route';

// Stream a completed file from one of the account's own seedbox file servers back to the
// browser. The proxy/transcode/probe logic lives in the shared
// `streamSeedboxFile` helper (also used by the public rental route); this route
// only resolves the caller's own config and authorizes them.

// A single completed-file stream is a slow, long-lived response; don't let the
// platform try to statically optimize or cache it.
export const dynamic = 'force-dynamic';

async function proxy(request: NextRequest, method: 'GET' | 'HEAD'): Promise<Response> {
  // Session cookie, or the signed ct a Chromecast carries for a cast file.
  const sessionUser = await getCurrentUser();
  const claims = sessionUser ? null : await castClaimsFrom(request.url);
  const user = sessionUser ?? (claims ? { id: claims.userId } : null);
  if (!user) {
    return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
  }
  const filePath = request.nextUrl.searchParams.get('path');
  if (!filePath) {
    return NextResponse.json({ error: 'A file path is required' }, { status: 400 });
  }

  // An account can have several seedboxes and a file is on one of them. `id`
  // names the box when the caller knows it; without it the boxes are tried in
  // order (default first) and the first that has the file serves it. Before
  // this only the default box was ever asked, so anything on a second box 404'd.
  const wanted = request.nextUrl.searchParams.get('id');
  const all = (await loadAllSeedboxes(user.id)).filter((b) => b.config.files);
  const boxes = wanted ? all.filter((b) => b.id === wanted) : all;
  if (boxes.length === 0) {
    return NextResponse.json(
      { error: wanted ? 'That seedbox has no file server on this account' : 'No seedbox file server is configured' },
      { status: 404 }
    );
  }

  const options = {
    method,
    range: request.headers.get('range'),
    probe: Boolean(request.nextUrl.searchParams.get('probe')),
  };
  let last: Response | null = null;
  for (const box of boxes) {
    const res = await streamSeedboxFile(box.config.files as SeedboxFilesConfig, filePath, options);
    // 404 means "not on this box": let go of the body and ask the next one.
    if (res.status !== 404) return res;
    await res.body?.cancel().catch(() => undefined);
    last = res;
  }
  return last ?? NextResponse.json({ error: 'File not found on any seedbox' }, { status: 404 });
}

async function handleGET(request: NextRequest): Promise<Response> {
  return proxy(request, 'GET');
}

export async function HEAD(request: NextRequest): Promise<Response> {
  return proxy(request, 'HEAD');
}

export const GET = withVaultErrors(handleGET);
