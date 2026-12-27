/**
 * GET /api/hdtilt/callback
 *
 * hdtilt OAuth redirect target. Verifies the CSRF state, exchanges the code for
 * tokens (public PKCE client, no secret), stores them server-side, kicks off the
 * first library pull in the background, and redirects to /live-tv?hdtilt=connected.
 *
 * The first pull is NOT awaited: a large Xtream line can take many seconds to
 * read, and waiting here would read as a hang on the Allow click. The connection
 * is saved; the playlists appear as the pull finishes, and a re-sync completes it
 * if a restart interrupts the first pull.
 */

import { NextRequest, NextResponse } from 'next/server';
import { getUserIdFromRequest } from '@/lib/youtube/request-auth';
import {
  hdtiltConfig,
  decodePending,
  stateMatches,
  exchangeCode,
  expiryFrom,
  saveHdtiltAccount,
  pullHdtiltLibrary,
  OAUTH_COOKIE,
  OAUTH_COOKIE_PATH,
  RETURN_PATH,
} from '@/lib/hdtilt';

function back(origin: string, params: Record<string, string>): NextResponse {
  const url = new URL(RETURN_PATH, origin);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const res = NextResponse.redirect(url);
  res.cookies.set(OAUTH_COOKIE, '', { path: OAUTH_COOKIE_PATH, maxAge: 0 });
  return res;
}

export async function GET(request: NextRequest): Promise<Response> {
  const cfg = hdtiltConfig();
  const origin = cfg?.siteUrl ?? new URL(request.url).origin;

  if (!cfg) return back(origin, { hdtilt_error: 'hdtilt_off' });

  const userId = await getUserIdFromRequest(request);
  if (!userId) return back(origin, { hdtilt_error: 'sign_in_required' });

  const { searchParams } = new URL(request.url);
  const oauthError = searchParams.get('error');
  if (oauthError) return back(origin, { hdtilt_error: oauthError });

  const code = searchParams.get('code');
  const state = searchParams.get('state');

  const pending = decodePending(request.cookies.get(OAUTH_COOKIE)?.value);
  if (!pending || !stateMatches(pending.state, state ?? '')) {
    return back(origin, { hdtilt_error: 'state_mismatch' });
  }
  if (!code) return back(origin, { hdtilt_error: 'missing_code' });

  try {
    const tokens = await exchangeCode(cfg, code, pending.verifier);
    if (!tokens?.access_token) return back(origin, { hdtilt_error: 'no_token' });

    await saveHdtiltAccount({
      userId,
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token ?? null,
      expiresAt: expiryFrom(tokens.expires_in),
    });

    // Fire-and-forget: pull in the background, redirect now.
    void pullHdtiltLibrary(userId).catch((err) =>
      console.warn('[hdtilt] first pull failed:', err instanceof Error ? err.message : err)
    );

    return back(origin, { hdtilt: 'connected' });
  } catch (err) {
    console.error('[hdtilt] callback failed:', err);
    return back(origin, { hdtilt_error: 'oauth_failed' });
  }
}
