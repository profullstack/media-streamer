/**
 * GET /api/hdtilt/connect
 *
 * Begins the hdtilt OAuth 2.1 + PKCE flow for a signed-in bittorrented user.
 * Stores the PKCE verifier + state in a short-lived httpOnly cookie and
 * redirects to hdtilt's authorize endpoint. No OAuth `scope` is sent (hdtilt
 * defines none and rejects an unknown one).
 */

import { NextRequest, NextResponse } from 'next/server';
import { getUserIdFromRequest } from '@/lib/youtube/request-auth';
import {
  hdtiltConfig,
  authorizeUrl,
  newPendingAuth,
  encodePending,
  OAUTH_COOKIE,
  OAUTH_COOKIE_PATH,
  OAUTH_COOKIE_MAX_AGE,
  RETURN_PATH,
} from '@/lib/hdtilt';

export async function GET(request: NextRequest): Promise<Response> {
  const cfg = hdtiltConfig();
  if (!cfg) {
    const url = new URL(`${RETURN_PATH}?hdtilt_error=hdtilt_off`, new URL(request.url).origin);
    return NextResponse.redirect(url);
  }

  const userId = await getUserIdFromRequest(request);
  if (!userId) {
    const url = new URL(`${RETURN_PATH}?hdtilt_error=sign_in_required`, cfg.siteUrl);
    return NextResponse.redirect(url);
  }

  const pending = newPendingAuth(new URL(request.url).searchParams.get('next'));
  const response = NextResponse.redirect(authorizeUrl(cfg, pending));
  response.cookies.set(OAUTH_COOKIE, encodePending(pending), {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: OAUTH_COOKIE_PATH,
    maxAge: OAUTH_COOKIE_MAX_AGE,
  });
  return response;
}
