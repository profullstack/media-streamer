/**
 * POST /oauth/decide: Allow or Deny, from our own consent pages. The session cookie says who,
 * the Origin header says it was our page that asked. Only an admin can allow: the token
 * publishes to a public page.
 */
import { NextRequest, NextResponse } from 'next/server';
import { requireAdminUser } from '@/lib/admin';
import { getCurrentUser } from '@/lib/auth';
import { checkAuthorize, decideDevice, errorRedirect, isUserCode, issueCode, siteOrigin } from '@/lib/mcp-oauth';
import { fromOurPage } from '@/lib/mcp-oauth/http';
import { getServerClient } from '@/lib/supabase';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const say = (body: Record<string, unknown>, status = 200): NextResponse => NextResponse.json(body, { status, headers: { 'cache-control': 'no-store' } });

export async function POST(request: NextRequest): Promise<NextResponse> {
  if (!fromOurPage(request, siteOrigin())) return say({ error: 'This has to be answered on bittorrented.com.' }, 403);
  const user = await getCurrentUser();
  if (!user) return say({ error: 'Sign in again.' }, 401);
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body.approve !== 'boolean') return say({ error: 'Choose Allow or Deny.' }, 400);
  if (body.approve && !(await requireAdminUser(user.id))) return say({ error: 'This account may not publish on BitTorrented.' }, 403);
  const db = getServerClient();

  if (body.user_code !== undefined) {
    if (!isUserCode(body.user_code)) return say({ error: 'Check the code: eight letters.' }, 400);
    const known = await decideDevice(db, body.user_code, user.id, body.approve);
    return known ? say({ done: true }) : say({ error: 'That code is wrong, used or too old. Start again in the terminal.' }, 409);
  }

  const check = await checkAuthorize(db, body);
  if (!check.ok) return 'redirect' in check ? say({ redirect: check.redirect }) : say({ error: check.description }, 400);
  if (!body.approve) return say({ redirect: errorRedirect(check.redirectUri, 'access_denied', 'The request was denied', check.state) });
  try {
    return say({ redirect: await issueCode(db, check, user.id) });
  } catch (error) {
    console.error('[oauth] decide failed:', error instanceof Error ? error.message : error);
    return say({ error: 'Something went wrong. Try again.' }, 500);
  }
}
