/**
 * Next.js Proxy (middleware)
 *
 * The one live proxy file. In order:
 * - Charges AI training crawlers for access (402 + x402 offer) via the crawl gateway
 * - Refreshes the Supabase session cookie when the access token is about to expire
 * - Meters every route at 100 req/min per caller, selling a pass to whoever goes over
 * - Blocks known bots/crawlers from hitting API routes (with exceptions for good bots)
 * - Enforces profile selection for authenticated users
 * - Stores a valid ?ref= referral code in a cookie
 *
 * The session refresh and referral cookie used to live in a root middleware.ts
 * that Next never loaded (with the app under src/, only src/proxy.ts is
 * scanned), so they are folded in here.
 */

import { NextRequest, NextResponse } from 'next/server';
import { trackReferralCode } from '@profullstack/stack/referrals';
import { gateway, hasSessionCookie } from '@/lib/crawl-gateway';
import { meter } from '@/lib/throttle';
import { CAST_TOKEN_PARAM, isCastablePath, verifyCastToken } from '@/lib/cast/token';
import { SITE_OFFLINE, offlineResponse, openWhileInviteOnly, stillServed } from '@/lib/site-offline';
import { signupsOpen } from '@/lib/open-signups';
import { LEGAL_MODE, goneResponse, legallyServed, paidFeatureFor, upgradeResponse } from '@/lib/legal-mode';
import { type Access, accessTokenOf, carryAccess, castAccess, isSignInPath, requestAccess } from '@/lib/admin-gate';

// =============================================================================
// Rate Limiting (in-memory sliding window)
// =============================================================================

interface RateLimitEntry {
  timestamps: number[];
}

/** IP -> rate limit tracking */
const rateLimitStore = new Map<string, RateLimitEntry>();

/** Last cleanup timestamp */
let lastCleanup = Date.now();
const CLEANUP_INTERVAL_MS = 60_000; // 60s
const WINDOW_MS = 60_000; // 1 minute sliding window

/** Rate limit tiers (requests per minute) */
const RATE_LIMITS = {
  goodBot: 10,    // Googlebot, Bingbot, Applebot
  badBot: 5,      // All other bots
} as const;

/**
 * Clean up expired entries to prevent memory leaks.
 * Runs at most once per CLEANUP_INTERVAL_MS.
 */
function cleanupExpiredEntries(): void {
  const now = Date.now();
  if (now - lastCleanup < CLEANUP_INTERVAL_MS) return;
  lastCleanup = now;

  const cutoff = now - WINDOW_MS;
  for (const [key, entry] of rateLimitStore) {
    // Remove timestamps older than the window
    entry.timestamps = entry.timestamps.filter(ts => ts > cutoff);
    // Remove the entry entirely if no timestamps remain
    if (entry.timestamps.length === 0) {
      rateLimitStore.delete(key);
    }
  }
}

/**
 * Check rate limit for a given key.
 * Returns { allowed: true } or { allowed: false, retryAfterSec }.
 */
function checkRateLimit(key: string, maxRequests: number): { allowed: boolean; retryAfterSec?: number } {
  cleanupExpiredEntries();

  const now = Date.now();
  const cutoff = now - WINDOW_MS;
  let entry = rateLimitStore.get(key);

  if (!entry) {
    entry = { timestamps: [] };
    rateLimitStore.set(key, entry);
  }

  // Remove timestamps outside the window
  entry.timestamps = entry.timestamps.filter(ts => ts > cutoff);

  if (entry.timestamps.length >= maxRequests) {
    // Calculate when the oldest request in the window expires
    const oldestInWindow = entry.timestamps[0];
    const retryAfterMs = oldestInWindow + WINDOW_MS - now;
    return { allowed: false, retryAfterSec: Math.ceil(retryAfterMs / 1000) };
  }

  entry.timestamps.push(now);
  return { allowed: true };
}

/**
 * Extract client IP from request headers (handles proxies).
 */
function getClientIp(request: NextRequest): string {
  return (
    request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ??
    request.headers.get('x-real-ip') ??
    'unknown'
  );
}

// =============================================================================
// Bot Detection
// =============================================================================

/**
 * Known good bots that should be rate-limited but NOT blocked
 */
const GOOD_BOT_PATTERNS = [
  /googlebot/i,
  /bingbot/i,
  /applebot/i,
];

/**
 * All bot user-agent patterns (case-insensitive match)
 */
const BOT_PATTERNS = [
  /googlebot/i,
  /bingbot/i,
  /slurp/i,          // Yahoo
  /duckduckbot/i,
  /baiduspider/i,
  /yandexbot/i,
  /sogou/i,
  /exabot/i,
  /facebot/i,
  /facebookexternalhit/i,
  /ia_archiver/i,    // Alexa
  /mj12bot/i,
  /ahrefsbot/i,
  /semrushbot/i,
  /dotbot/i,
  /rogerbot/i,
  /seznambot/i,
  /petalbot/i,
  /applebot/i,
  /twitterbot/i,
  /linkedinbot/i,
  /whatsapp/i,
  /telegrambot/i,
  /discordbot/i,
  /slack/i,
  /crawler/i,
  /spider/i,
  /bot\b/i,          // Generic "bot" word boundary
  /crawl/i,
  /archive\.org_bot/i,
  /ccbot/i,
  /gptbot/i,
  /chatgpt/i,
  /anthropic/i,
  /claude/i,
  /bytespider/i,
  /amazonbot/i,
];

function isBot(userAgent: string | null): boolean {
  if (!userAgent) return false;
  return BOT_PATTERNS.some((pattern) => pattern.test(userAgent));
}

function isGoodBot(userAgent: string | null): boolean {
  if (!userAgent) return false;
  return GOOD_BOT_PATTERNS.some((pattern) => pattern.test(userAgent));
}

// =============================================================================
// Rate-limited path matching
// =============================================================================

/** API paths that are expensive and need strict rate limiting */
const EXPENSIVE_API_PATHS = [
  '/api/search/',
  '/api/dht/',
  '/api/torrent-search',
];

function isExpensiveApiRoute(pathname: string): boolean {
  return EXPENSIVE_API_PATHS.some(p => pathname.startsWith(p));
}

// =============================================================================
// Supabase session refresh
// =============================================================================

/**
 * Handles auth token refresh for Supabase session management. Without this,
 * expired access tokens cause `getCurrentUser()` to fail because the refreshed
 * tokens from `setSession()` are never written back to the cookie.
 *
 * CIRCUIT BREAKER: under memory pressure or repeated failures, token refresh
 * is skipped to prevent cascading failures. The stale token is handled
 * gracefully by getCurrentUser().
 */

const AUTH_COOKIE_NAME = 'sb-auth-token';
const COOKIE_MAX_AGE = 7 * 24 * 60 * 60; // 7 days

// Token refresh timeout - short to prevent blocking requests
const REFRESH_TIMEOUT_MS = 3000; // 3 seconds

let consecutiveFailures = 0;
let lastFailureTime = 0;
const MAX_CONSECUTIVE_FAILURES = 10;
const CIRCUIT_RESET_MS = 15000; // 15 seconds

/** Check if circuit breaker is open (should skip refresh) */
function isCircuitOpen(): boolean {
  if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
    // Check if enough time has passed to reset
    if (Date.now() - lastFailureTime > CIRCUIT_RESET_MS) {
      consecutiveFailures = 0;
      return false;
    }
    return true;
  }
  return false;
}

function recordFailure(): void {
  consecutiveFailures++;
  lastFailureTime = Date.now();
}

function recordSuccess(): void {
  consecutiveFailures = 0;
}

/**
 * Decode a JWT payload without verifying signature.
 * Used only to check expiry — actual validation is done by Supabase.
 * Web APIs only (no Buffer), so this also runs at the edge.
 */
function decodeJwtPayload(token: string): { exp?: number } | null {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
    const bytes = Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes)) as { exp?: number };
  } catch {
    return null;
  }
}

interface SessionTokens {
  access_token: string;
  refresh_token: string;
}

interface SupabaseRefreshResponse {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  token_type: string;
}

/** What the session refresh wants written to the auth cookie, if anything. */
interface SessionCookieUpdate {
  value: string;
  maxAge: number;
}

/**
 * Refresh the Supabase session if its access token expires within 60s.
 * Resolves to the cookie update to apply to the outgoing response, or null
 * when nothing needs to change. Never throws and never blocks longer than
 * REFRESH_TIMEOUT_MS.
 */
async function refreshSession(request: NextRequest): Promise<SessionCookieUpdate | null> {
  const authCookie = request.cookies.get(AUTH_COOKIE_NAME);
  if (!authCookie?.value) return null;

  // Parse the stored session
  let session: SessionTokens;
  try {
    session = JSON.parse(decodeURIComponent(authCookie.value)) as SessionTokens;
  } catch {
    return null;
  }
  if (!session.access_token || !session.refresh_token) return null;

  // Check if the access token is expired or about to expire (within 60s)
  const payload = decodeJwtPayload(session.access_token);
  if (!payload?.exp) return null;
  const now = Math.floor(Date.now() / 1000);
  if (payload.exp - now > 60) return null; // still fresh

  const supabaseUrl = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
  const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY;
  if (!supabaseUrl || !supabaseAnonKey) {
    // Only log once per circuit reset to avoid spam
    if (consecutiveFailures === 0) {
      console.error('[Proxy] Missing SUPABASE_URL or SUPABASE_ANON_KEY for token refresh');
    }
    return null;
  }

  // Circuit breaker: skip refresh if we've had too many recent failures
  if (isCircuitOpen()) return null;

  try {
    // Use AbortController for timeout to prevent hanging requests
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), REFRESH_TIMEOUT_MS);

    const refreshResponse = await fetch(`${supabaseUrl}/auth/v1/token?grant_type=refresh_token`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'apikey': supabaseAnonKey,
      },
      body: JSON.stringify({ refresh_token: session.refresh_token }),
      signal: controller.signal,
    });

    clearTimeout(timeoutId);

    if (!refreshResponse.ok) {
      recordFailure();
      if (consecutiveFailures === 1) {
        console.error('[Proxy] Token refresh failed:', refreshResponse.status);
      }
      // DON'T clear the cookie on a transient failure — the stale token may
      // still work for API routes that do their own refresh via setSession().
      // Only clear on 401 (token truly revoked).
      return refreshResponse.status === 401 ? { value: '', maxAge: 0 } : null;
    }

    const data = (await refreshResponse.json()) as SupabaseRefreshResponse;
    if (!data.access_token || !data.refresh_token) {
      recordFailure();
      if (consecutiveFailures === 1) {
        console.error('[Proxy] Token refresh returned incomplete data');
      }
      return null;
    }

    recordSuccess();
    return {
      // Plain JSON: withSession's cookies.set percent-encodes it. Encoding here as well
      // put a doubly encoded cookie in the browser (see parseSessionCookie).
      value: JSON.stringify({ access_token: data.access_token, refresh_token: data.refresh_token }),
      maxAge: COOKIE_MAX_AGE,
    };
  } catch (error) {
    recordFailure();
    if (consecutiveFailures === 1) {
      console.error('[Proxy] Token refresh error:', error);
    }
    // Don't break the request — let getCurrentUser() handle the stale token
    return null;
  }
}

/**
 * Write the refreshed session onto whatever response goes out — a pass-
 * through, a redirect or a 429 alike. Supabase rotates refresh tokens, so a
 * refresh whose result is dropped would sign the user out on the next request.
 */
function withSession<T extends NextResponse>(response: T, update: SessionCookieUpdate | null): T {
  if (update) {
    response.cookies.set(AUTH_COOKIE_NAME, update.value, {
      path: '/',
      httpOnly: true,
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production',
      maxAge: update.maxAge,
    });
  }
  return response;
}

// =============================================================================
// Profile enforcement
// =============================================================================

/**
 * Pages that don't require profile selection
 */
const PROFILE_EXEMPT_PATHS = [
  '/select-profile',
  // The admin console is account-level; it does not need a viewing profile.
  '/admin',
  '/login',
  '/signup',
  // The invite-only screen is where the offline gate sends members; sending them on to
  // /select-profile from there would bounce straight back (site-offline.ts).
  '/invite-only',
  '/invites',
  '/i/',
  '/api/invites',
  '/auth',
  '/pricing',
  // Where the home page sends a member in legal mode: account-level, like /pricing.
  '/features',
  '/free-music',
  '/hire-a-seeder',
  // Connecting ChatGPT or a terminal is account-level: a detour to /select-profile loses the request.
  '/oauth',
  '/mcp',
  '/api/auth',
  '/api/profiles',
  // The nixamp OAuth round trip. Bouncing somebody to /select-profile in the
  // middle of a consent flow loses the code, the state and the verifier, and
  // lands them back here with nothing connected and no way to tell why.
  '/api/v1/nixamp',
  // The same for Sign in with / Connect CoinPay.
  '/api/v1/coinpay',
  // Customer webhooks are account-level, and an API token carries no profile.
  '/api/v1/webhooks',
  // The key vault is account-level too.
  '/api/vault',
  '/_next',
  '/favicon',
  '/manifest',
  '/robots.txt',
  '/sitemap',
];

function isProfileExempt(pathname: string): boolean {
  return PROFILE_EXEMPT_PATHS.some((p) => pathname.startsWith(p));
}

// =============================================================================
// Members only
// =============================================================================

/**
 * bittorrented.com is members-only. A request that carries neither a session
 * cookie, nor an Authorization header, nor a live crawl pass is sent to
 * /login (a page) or answered 401 (an API call), unless the path is one of
 * the few a stranger needs: the
 * way in, the pages that say what the service is and costs, the blog, the
 * crawl sales page, what search engines read, the auth API, and the endpoints
 * other machines call with credentials of their own (payment and autoblog
 * webhooks, cron, health, and the share and playlist URLs whose address is
 * the credential).
 *
 * The gate runs after the crawl gateway and the rate limits, so a training
 * crawler is still charged and a flood is still throttled, and before the
 * profile check, so nobody without a session is bounced to /select-profile.
 * Search engines and preview bots are not exempt: the point is that nothing
 * behind the door is on the open web any more.
 */
const PUBLIC_PATHS = [
  '/login',
  '/signup',
  '/invite-only',
  // Short invite links: /i/<code> sends a stranger on to /signup?invite=<code>.
  '/i',
  '/forgot-password',
  '/reset-password',
  '/pricing',
  // The plan's sales pages: what it opens, and the coins the pricing page lists.
  '/features',
  '/api/supported-coins',
  // Our own music as torrents, for anybody (src/lib/own-music).
  '/free-music',
  '/hire-a-seeder',
  // The MCP server and its sign-in carry their own tokens (src/app/mcp, src/app/oauth).
  '/mcp',
  '/oauth',
  // The torlink installer a machine downloads with curl; it holds no secret.
  '/torlink',
  '/terms',
  '/privacy',
  '/blog',
  '/crawl',
  '/robots.txt',
  '/sitemap.xml',
  '/sitemaps',
  '/sw.js',
  '/.well-known',
  '/api/auth',
  // The VAPID public key is public by definition (every subscribed browser
  // holds it); serving it without a session keeps the push setup checkable.
  '/api/push/vapid-public-key',
  // Sign in with nixamp: the OAuth round trip starts and ends without a
  // session here, because getting one is what it is for.
  '/api/v1/nixamp/oauth',
  // Sign in with CoinPay, for the same reason.
  '/api/v1/coinpay/oauth',
  // "Get from logicsrc": the route itself sends a signed-out visitor to /login and back.
  '/api/v1/logicsrc/grant',
  // A member's own Nixamp server copying a file they handed over. No session:
  // the signed, expiring, one-file grant in the path is the permission.
  '/api/v1/nixamp/files',
  '/api/webhooks',
  '/api/cron',
  '/api/health',
  '/api/public',
  // The advert for a break. Behind the members gate it answered
  // "Sign in required" rather than a creative, so every break went unfilled —
  // and the listener an advert exists to monetise is exactly the one who has
  // not signed in. Nothing here is private: it returns one public media URL
  // that the ad network chose and metered.
  '/api/ads',
];

export function isPublicPath(pathname: string): boolean {
  if (pathname.startsWith('/manifest')) return true; // manifest.json / manifest.webmanifest
  return PUBLIC_PATHS.some((p) => pathname === p || pathname.startsWith(`${p}/`));
}

/** A session cookie, or any Authorization header: the route behind it verifies the token. */
function isSignedIn(request: NextRequest): boolean {
  return hasSessionCookie(request) || Boolean(request.headers.get('authorization'));
}

/** A live crawl pass opens the door too: a day of the site is exactly what the crawler bought at /crawl. */
async function hasCrawlPass(request: NextRequest): Promise<boolean> {
  const token = gateway.passFrom(request);
  return token ? gateway.verifyPass(token) : false;
}

/**
 * A Chromecast fetching a stream the viewer cast: it carries no cookie, only
 * the signed `?ct=` token, and only the media routes accept one. The route
 * still checks the token's user (subscription, SiriusXM account) itself.
 */
async function hasCastToken(request: NextRequest): Promise<boolean> {
  if (!isCastablePath(request.nextUrl.pathname)) return false;
  const token = request.nextUrl.searchParams.get(CAST_TOKEN_PARAM);
  return token ? (await verifyCastToken(token)) !== null : false;
}

function membersOnlyResponse(request: NextRequest, isApiRoute: boolean): NextResponse {
  if (isApiRoute) {
    return new NextResponse(JSON.stringify({ error: 'Sign in required' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  const url = request.nextUrl.clone();
  const { pathname, search } = request.nextUrl;
  url.pathname = '/login';
  url.search = '';
  url.searchParams.set('reason', 'members');
  if (pathname !== '/') url.searchParams.set('redirect', `${pathname}${search}`);
  return NextResponse.redirect(url);
}

// =============================================================================
// Middleware
// =============================================================================

function make429Response(retryAfterSec: number, isJson: boolean): NextResponse {
  if (isJson) {
    return new NextResponse(
      JSON.stringify({ error: 'Too Many Requests' }),
      {
        status: 429,
        headers: {
          'Content-Type': 'application/json',
          'Retry-After': String(retryAfterSec),
        },
      }
    );
  }
  return new NextResponse('Too Many Requests', {
    status: 429,
    headers: {
      'Content-Type': 'text/plain',
      'Retry-After': String(retryAfterSec),
    },
  });
}

/**
 * logicsrc's machine endpoints (src/lib/logicsrc): the grant manifest logicsrc
 * fetches over TLS and the webhook it posts sealed keys to. Neither carries a
 * session; the nonce and the per-request Standard Webhooks signature are the
 * authentication, so no gate, crawl charge, meter or bot rule applies, and the
 * webhook's raw body reaches the route untouched.
 */
export function isLogicsrcMachinePath(pathname: string): boolean {
  return pathname === '/api/v1/logicsrc/webhook' || pathname.startsWith('/.well-known/logicsrc-grant/');
}

export async function proxy(request: NextRequest): Promise<Response> {
  if (isLogicsrcMachinePath(request.nextUrl.pathname)) return NextResponse.next();

  // --- 0. Supabase session refresh ---
  // First, and exactly once per request: the admin gate below must see a live access
  // token (an hour-old login would otherwise be refused), and Supabase rotates refresh
  // tokens, so refreshing twice in one request would log the user out. Every response
  // from here on carries the refreshed cookie, early ones included.
  const session = await refreshSession(request);
  const asNext = (res: Response) => withSession(res instanceof NextResponse ? res : new NextResponse(res.body, res), session);

  // Whether this is a member, and an admin, asked at most once per request and only when it
  // matters. The refreshed cookie, when there is one, holds the token to check.
  const cookies = session?.value
    ? { get: (name: string) => (name === 'sb-auth-token' ? { value: session.value } : request.cookies.get(name)) }
    : request.cookies;
  // A session just refreshed is the same account under a new token: what the gate knew of
  // the old one is its fallback for the new one if Supabase does not answer (admin-gate.ts).
  if (session?.value) {
    const before = accessTokenOf(request.cookies, null);
    const after = accessTokenOf(cookies, null);
    if (before && after && before !== after) carryAccess(before, after);
  }
  let access: Access | undefined;
  // A Chromecast casting for a member carries no cookie, only a signed cast token.
  const whoIs = async (): Promise<Access> => {
    if (access) return access;
    const viaSession = await requestAccess(cookies, request.headers.get('authorization'));
    access = viaSession.member ? viaSession : await castAccess(request.url);
    return access;
  };
  const isAdmin = async () => (await whoIs()).admin;

  // --- 0a. The site is offline and invite only (see src/lib/site-offline.ts) ---
  // Members only (src/lib/admin-gate.ts): an account needs an invite, so any signed-in
  // member gets the site. Signed-out visitors are sent to the invite-only screen, where
  // they can sign up with an invite or sign in.
  //
  // Honor the open-signups toggle (src/lib/open-signups.ts, an /admin switch): when it is
  // on, the invite requirement is lifted, so a PAGE no longer goes to /invite-only. The
  // signed-out visitor falls through to legal mode (0b: `/` -> /features) and the members
  // gate below, where the public surface (/features, /pricing, /signup, /blog, ...) is open
  // and anyone can create a free account. An API call still gets the members 401 either way
  // (reworded to point at /signup when open), since it has nothing to fall through to.
  // Flipping the toggle off restores the invite wall. Members always pass; /invite-only
  // still serves the closed case and direct visits.
  if (
    SITE_OFFLINE &&
    !stillServed(request.nextUrl.pathname) &&
    !isSignInPath(request.nextUrl.pathname) &&
    !openWhileInviteOnly(request.nextUrl.pathname) &&
    !(await whoIs()).member
  ) {
    const path = request.nextUrl.pathname;
    const isApi = path.startsWith('/api/');
    const open = await signupsOpen();
    if (isApi || !open) {
      return asNext(offlineResponse(path, request.url, isApi && open));
    }
  }

  // --- 0b. Legal mode: only reviewed features are served (see src/lib/legal-mode.ts) ---
  // Admins see every route (Anthony 2026-10-05: "fix all routes"); legal mode is what anyone
  // else would get. Nothing new is crawled or distributed: the crawler, workers and seedbox
  // content stay off on the boxes themselves.
  if (LEGAL_MODE && !(await isAdmin())) {
    const path = request.nextUrl.pathname;
    // The home page lists torrent media; until the licensed catalog replaces it, a member
    // lands on what their membership includes (src/app/features).
    if (path === '/') return asNext(NextResponse.redirect(new URL('/features', request.url)));
    // The member's own tools are part of a plan: served with one, an upgrade without.
    const feature = paidFeatureFor(path);
    if (feature) {
      if (!(await whoIs()).paid) return asNext(upgradeResponse(path, feature, request.url));
    } else if (!legallyServed(path)) {
      return asNext(goneResponse(path));
    }
  }

  // --- 1. Crawl gateway: training crawlers pay, everyone else carries on ---
  // Answers 402 (with an x402 offer) for GPTBot, ClaudeBot, CCBot,
  // meta-externalagent and friends, the sales page at /crawl for anyone, and
  // null for people, search engines and retrieval crawlers -- who fall
  // through to the behaviour below. A refused crawler never reaches Supabase.
  // The MCP server is not a page to crawl: ChatGPT calls it for a signed-in person, under a
  // name the gateway would charge, and its token is checked in the route.
  const agentCall = /^\/(mcp|oauth|\.well-known\/(oauth-|openid-configuration))(\/|$|protected|authorization)/.test(request.nextUrl.pathname);
  const answer = agentCall ? null : await gateway.handle(request);
  if (answer) return answer;

  const { pathname } = request.nextUrl;
  const userAgent = request.headers.get('user-agent');
  const clientIp = getClientIp(request);
  const isBotRequest = isBot(userAgent);
  const isGoodBotRequest = isGoodBot(userAgent);
  const isApiRoute = pathname.startsWith('/api/');

  // Log real client IP for API requests
  if (isApiRoute) {
    console.log(`[${request.method}] ${pathname} — ${clientIp}`);
  }

  // --- 2. Supabase session refresh: done once at the top (step 0); `session` is that result. ---

  // --- Bot handling for API routes ---
  if (isApiRoute && isBotRequest) {
    if (isGoodBotRequest) {
      // Good bots get a generous rate limit instead of a hard block
      const result = checkRateLimit(`bot:${clientIp}`, RATE_LIMITS.goodBot);
      if (!result.allowed) {
        console.log(`[rate-limit] Good bot rate limited: IP=${clientIp} UA=${userAgent?.slice(0, 80)} path=${pathname}`);
        return withSession(make429Response(result.retryAfterSec ?? 60, true), session);
      }
      // Allow through (don't block good bots)
    } else {
      // Bad bots: aggressive rate limit
      const result = checkRateLimit(`badbot:${clientIp}`, RATE_LIMITS.badBot);
      if (!result.allowed) {
        console.log(`[rate-limit] Bad bot rate limited: IP=${clientIp} UA=${userAgent?.slice(0, 80)} path=${pathname}`);
        return withSession(make429Response(result.retryAfterSec ?? 60, true), session);
      }
      // Block bad bots from expensive API routes entirely
      if (isExpensiveApiRoute(pathname)) {
        return withSession(
          new NextResponse(JSON.stringify({ error: 'Forbidden' }), {
            status: 403,
            headers: { 'Content-Type': 'application/json' },
          }),
          session
        );
      }
    }
  }

  // --- The site-wide allowance ---
  // 100 requests a minute per caller on EVERY route, with the expensive ones
  // kept at the numbers they were tuned to (see lib/throttle.ts). Going over
  // is answered 402 with the gate's own offer rather than 429, so a scraper
  // that declares nothing is sold the same pass GPTBot buys. The bot tiers
  // above still run first and stay tighter; this is the floor under them.
  const overLimit = await meter(request);
  if (overLimit) {
    console.log(`[throttle] ${overLimit.status}: IP=${clientIp} path=${pathname} UA=${userAgent?.slice(0, 80)}`);
    return withSession(overLimit as NextResponse, session);
  }

  // --- Members only ---
  // A referral link is for a stranger, and a stranger is exactly who lands
  // here, so the ?ref= cookie rides the redirect to /login too.
  if (
    !isPublicPath(pathname) &&
    !isSignedIn(request) &&
    !(await hasCastToken(request)) &&
    !(await hasCrawlPass(request))
  ) {
    return withSession(withReferral(request, membersOnlyResponse(request, isApiRoute)), session);
  }

  // --- Profile enforcement: authenticated users must select a profile ---
  const hasAuth = request.cookies.get(AUTH_COOKIE_NAME)?.value;
  const hasProfile = request.cookies.get('x-profile-id')?.value;

  if (hasAuth && !hasProfile && !isProfileExempt(pathname)) {
    // For page requests, redirect to profile selector
    if (!isApiRoute) {
      const url = request.nextUrl.clone();
      url.pathname = '/select-profile';
      url.searchParams.set('redirect', pathname);
      return withSession(NextResponse.redirect(url), session);
    }
  }

  return withSession(withReferral(request, NextResponse.next()), session);
}

/**
 * Store a valid ?ref= on the outgoing response. Validated before storing:
 * alphanumeric plus hyphens and underscores, at most 64 characters. Without
 * that, a crafted URL could inject arbitrary values, enabling referral fraud
 * and overflowing the cookie header.
 */
function withReferral<T extends NextResponse>(request: NextRequest, response: T): T {
  const ref = request.nextUrl.searchParams.get('ref');
  if (ref && /^[a-zA-Z0-9_-]{1,64}$/.test(ref)) {
    trackReferralCode(request, response);
  }
  return response;
}

export const config = {
  matcher: [
    /*
     * Match all routes except:
     * - _next/static (static files)
     * - _next/image (image optimization)
     * - favicon.ico, logo.svg, etc.
     * - Public assets (images, fonts, css, js, source maps)
     */
    '/((?!_next/static|_next/image|favicon\\.ico|logo\\.svg|.*\\.(?:png|jpg|jpeg|gif|webp|svg|ico|woff2?|ttf|eot|css|js|map)$).*)',
  ],
};
