/**
 * Who is asking: a signed-in member, and whether that member is an admin.
 *
 * The site is invite only (site-offline.ts): any verified account gets in, and since an
 * account can only be created with an invite, that is the invitation check. Anthony,
 * 2026-10-12: "its all live its just invite only". Admins (checkUserAdmin:
 * user_profiles.is_admin, or the legacy admin_users table) are also exempt from legal mode.
 *
 * The session is verified by Supabase (/auth/v1/user), not by decoding the cookie ourselves,
 * so a forged or expired token is refused. Every failure (no cookie, bad token, Supabase
 * unreachable, query error) answers "not an admin": this gate fails closed.
 *
 * Failing closed is not the same as remembering the failure. Supabase saying "no" (401,
 * 403) is an answer and is cached. Supabase not answering (a timeout, a network error, a
 * 5xx) is not: on 2026-12-29 the box was at a load of 80, one verification timed out, and
 * the "nobody" that came back was cached for a minute, so a signed-in admin's every click
 * went to the invite screen ("why does Seedboxes link go to invites page?"). When Supabase
 * does not answer, a token it has already vouched for keeps the answer it last got, until
 * the token itself expires; a token it has never vouched for is still nobody, but is asked
 * about again on the next request instead of being locked out for a minute.
 */

import { checkUserAdmin } from '@/lib/admin';
import { isSubscriptionActive } from '@/lib/subscription/check';

const AUTH_COOKIE_NAME = 'sb-auth-token';
const VERIFY_TIMEOUT_MS = 3000;
/** How long one verified answer is reused for the same access token. */
const CACHE_MS = 60_000;
/**
 * A member without a plan is asked again much sooner: somebody coming back from the
 * checkout should not be told "upgrade" for a minute after paying.
 */
const NO_PLAN_CACHE_MS = 10_000;

export interface Access {
  /** A real, verified account. */
  member: boolean;
  admin: boolean;
  /**
   * An active plan (trial, Premium or Family), which is what opens the paid features in
   * legal mode (src/lib/legal-mode.ts). Always true for an admin.
   */
  paid: boolean;
}

const NOBODY: Access = { member: false, admin: false, paid: false };

const cache = new Map<string, Access & { until: number }>();

/**
 * The last answer Supabase vouched for, per token, kept past the cache's minute for the
 * one case above: Supabase not answering. Never past the token's own expiry, nor
 * LAST_GOOD_MS, so somebody whose account or plan is gone is not kept in for long by an
 * outage.
 */
const LAST_GOOD_MS = 15 * 60_000;
const lastGood = new Map<string, Access & { until: number }>();

/** When the token says it expires, in ms. Unverified: only ever used to shorten a memory. */
function expiryOf(token: string): number {
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')) as { exp?: unknown };
    return typeof payload.exp === 'number' ? payload.exp * 1000 : Number.POSITIVE_INFINITY;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

function vouched(token: string, access: Access): void {
  if (!access.member) return;
  if (lastGood.size > 1000) lastGood.clear();
  lastGood.set(token, { ...access, until: Math.min(Date.now() + LAST_GOOD_MS, expiryOf(token)) });
}

function lastVouched(token: string): Access | null {
  const hit = lastGood.get(token);
  if (!hit) return null;
  if (hit.until <= Date.now()) {
    lastGood.delete(token);
    return null;
  }
  return view(hit);
}

/**
 * The proxy has just exchanged a refresh token for a new session (src/proxy.ts). Supabase
 * issued the new access token to us in answer to the old session, so it is the same
 * account: what was last vouched for the old token stands for the new one too, should
 * Supabase not answer when the new one is first checked. A fallback only; the new token
 * is still verified, and a "no" still wins.
 */
export function carryAccess(fromToken: string, toToken: string): void {
  const known = lastVouched(fromToken);
  if (known && !lastGood.has(toToken)) vouched(toToken, known);
}

/** Forget every answer (tests). */
export function resetAccessCache(): void {
  cache.clear();
  lastGood.clear();
}

function remember(key: string, access: Access, until = Date.now() + CACHE_MS): Access {
  if (cache.size > 1000) cache.clear();
  if (access.member && !access.paid) until = Math.min(until, Date.now() + NO_PLAN_CACHE_MS);
  cache.set(key, { ...access, until });
  return access;
}

const view = (hit: Access): Access => ({ member: hit.member, admin: hit.admin, paid: hit.paid });

type AdminCheck = (userId: string) => Promise<{ isAdmin: boolean }>;
type PlanCheck = (userId: string) => Promise<boolean>;

const hasActivePlan: PlanCheck = async (userId) => (await isSubscriptionActive(userId)).active;

/** Admin first; a plan lookup that fails means "no plan", never "not a member". */
async function accessOf(userId: string, check: AdminCheck, plan: PlanCheck): Promise<Access> {
  const admin = (await check(userId)).isAdmin;
  const paid = admin || (await plan(userId).catch(() => false));
  return { member: true, admin, paid };
}

/**
 * Sign-in pages stay reachable so a member can log in. Signup is open only with an invite (site-offline.ts).
 * The OAuth round trips of Sign in with CoinPay and Sign in with nixamp too: they start and
 * end without a session, because getting one is what they are for. Both sign in only an
 * account that already bound that identity (never by email), so they open nothing new.
 */
const SIGN_IN = ['/login', '/forgot-password', '/reset-password', '/api/auth', '/api/v1/coinpay/oauth', '/api/v1/nixamp/oauth'];

export function isSignInPath(pathname: string): boolean {
  return SIGN_IN.some((p) => pathname === p || pathname.startsWith(`${p}/`));
}

interface CookieReader {
  get(name: string): { value: string } | undefined;
}

/** The caller's access token, from the session cookie or an Authorization header. */
export function accessTokenOf(cookies: CookieReader, authorization: string | null): string | null {
  const bearer = authorization?.match(/^Bearer\s+(\S+)$/i)?.[1];
  if (bearer) return bearer;
  const raw = cookies.get(AUTH_COOKIE_NAME)?.value;
  if (!raw) return null;
  try {
    const session = JSON.parse(decodeURIComponent(raw)) as { access_token?: unknown };
    return typeof session.access_token === 'string' ? session.access_token : null;
  } catch {
    return null;
  }
}

/** What Supabase said about a token: whose it is, that it is nobody's, or nothing we can use. */
type Verdict = { kind: 'user'; userId: string } | { kind: 'refused' } | { kind: 'unknown' };

async function verify(token: string): Promise<Verdict> {
  const url = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY;
  if (!url || !anon) return { kind: 'unknown' };
  let res: Response;
  try {
    res = await fetch(`${url}/auth/v1/user`, {
      headers: { apikey: anon, authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS),
    });
  } catch {
    // Timed out or unreachable: not an answer.
    return { kind: 'unknown' };
  }
  if (res.ok) {
    const user = (await res.json().catch(() => ({}))) as { id?: unknown };
    return typeof user.id === 'string' ? { kind: 'user', userId: user.id } : { kind: 'refused' };
  }
  // A bad or expired token is told so by status. Anything else (429, 5xx, a proxy's
  // error page) is the service struggling, not a verdict on the token.
  return res.status === 400 || res.status === 401 || res.status === 403 ? { kind: 'refused' } : { kind: 'unknown' };
}

export async function requestAccess(
  cookies: CookieReader,
  authorization: string | null,
  check: AdminCheck = checkUserAdmin,
  plan: PlanCheck = hasActivePlan
): Promise<Access> {
  const token = accessTokenOf(cookies, authorization);
  if (!token) return NOBODY;
  const hit = cache.get(token);
  if (hit && hit.until > Date.now()) return view(hit);
  const verdict = await verify(token);
  if (verdict.kind === 'refused') {
    lastGood.delete(token);
    return remember(token, NOBODY);
  }
  if (verdict.kind === 'unknown') {
    // Not cached: the next request asks again. A token already vouched for keeps its answer.
    return lastVouched(token) ?? NOBODY;
  }
  let access: Access;
  try {
    access = await accessOf(verdict.userId, check, plan);
  } catch {
    // The account is real; what it may do could not be read. Again not an answer to keep.
    return lastVouched(token) ?? NOBODY;
  }
  vouched(token, access);
  return remember(token, access);
}

export async function isAdminRequest(
  cookies: CookieReader,
  authorization: string | null,
  check: (userId: string) => Promise<{ isAdmin: boolean }> = checkUserAdmin
): Promise<boolean> {
  return (await requestAccess(cookies, authorization, check)).admin;
}

/**
 * A Chromecast fetching what a member cast: no cookie, only the signed `ct`
 * (src/lib/cast/token.ts), and only on the media routes a cast token opens.
 * The token's user counts as a member, and as an admin by the same check as a
 * session; it fails closed the same way.
 */
export async function castAccess(
  requestUrl: string,
  check: AdminCheck = checkUserAdmin,
  plan: PlanCheck = hasActivePlan
): Promise<Access> {
  const { CAST_TOKEN_PARAM, isCastablePath, verifyCastToken } = await import('@/lib/cast/token');
  let url: URL;
  try {
    url = new URL(requestUrl);
  } catch {
    return NOBODY;
  }
  if (!isCastablePath(url.pathname)) return NOBODY;
  const token = url.searchParams.get(CAST_TOKEN_PARAM);
  if (!token) return NOBODY;
  const key = `cast:${token}`;
  const hit = cache.get(key);
  if (hit && hit.until > Date.now()) return view(hit);
  let access = NOBODY;
  // Never remember a yes past the token's own expiry.
  let until = Date.now() + CACHE_MS;
  try {
    const claims = await verifyCastToken(token);
    if (claims) {
      access = await accessOf(claims.userId, check, plan);
      until = Math.min(until, claims.expiresAt * 1000);
    }
  } catch {
    access = NOBODY;
  }
  return remember(key, access, until);
}

export async function isAdminCastRequest(
  requestUrl: string,
  check: (userId: string) => Promise<{ isAdmin: boolean }> = checkUserAdmin
): Promise<boolean> {
  return (await castAccess(requestUrl, check)).admin;
}
