/**
 * hdtilt OAuth client (ported from tipoffwatch.com's hdtilt-connect.js).
 *
 * hdtilt.com is the house IPTV account: a user keeps their provider lines there
 * and each streaming site mirrors them, so a line is managed once. This module
 * is the client half of that for bittorrented.com: OAuth 2.1 authorization code
 * + PKCE (S256) + state, a PUBLIC client (no secret), with an exact redirect of
 * https://bittorrented.com/api/hdtilt/callback.
 *
 * Every function here is framework-agnostic and pure (uses only `node:crypto`
 * and `fetch`), so it is exercised directly in unit tests and called from the
 * Next.js route handlers.
 *
 * The resulting `ht_at_` access token reads GET /api/library; it is never
 * written back to the client. A refresh token (grant_type=refresh_token) renews
 * it when it lapses. No OAuth `scope` is ever sent: hdtilt defines none and
 * rejects an unknown scope with "unknown scope".
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/** Where hdtilt redirects back to after the user approves. */
export const CALLBACK_PATH = '/api/hdtilt/callback';
/** Where the connect flow begins (requires an authenticated bittorrented user). */
export const CONNECT_PATH = '/api/hdtilt/connect';
/** httpOnly cookie that carries the short-lived PKCE verifier + state. */
export const OAUTH_COOKIE = 'bt_ht_oauth';
export const OAUTH_COOKIE_PATH = '/';
export const OAUTH_COOKIE_MAX_AGE = 600; // 10 minutes
/** Where the user lands after a connect/sync/disconnect. */
export const RETURN_PATH = '/live-tv';
const DEFAULT_ISSUER = 'https://hdtilt.com';
const DEFAULT_SITE_URL = 'https://bittorrented.com';
const DEFAULT_CLIENT_ID = 'bittorrented-web';

export interface HdtiltConfig {
  issuer: string;
  clientId: string;
  siteUrl: string;
}

export interface PendingAuth {
  state: string;
  verifier: string;
  next: string;
  /** Only present when freshly minted (the challenge travels to hdtilt). */
  challenge?: string;
}

export interface HdtiltTokenResponse {
  access_token: string;
  refresh_token?: string;
  token_type?: string;
  expires_in?: number;
  scope?: string;
}

/** An hdtilt library source: a raw URL string, `{ url }`, or an Xtream login. */
export type HdtiltSource =
  | string
  | { url?: string; server?: string; username?: string; password?: string }
  | null
  | undefined;

export interface HdtiltLibraryPlaylist {
  id?: string | number;
  name?: string;
  source?: HdtiltSource;
}

export interface HdtiltLibrary {
  version?: string | number | null;
  data?: { playlists?: HdtiltLibraryPlaylist[] };
}

/**
 * Null when connect is turned off (HDTILT_CONNECT=0). `clientId` defaults to the
 * id this site is registered under in hdtilt's PARTNER_CLIENTS; there is no
 * secret because a public PKCE client proves itself with the verifier and a
 * redirect locked to its own domain. The site URL follows the same env the rest
 * of the app uses (NEXT_PUBLIC_APP_URL).
 */
export function hdtiltConfig(env: NodeJS.ProcessEnv = process.env): HdtiltConfig | null {
  if ((env.HDTILT_CONNECT ?? '1') === '0') return null;
  const issuer = (env.HDTILT_URL || DEFAULT_ISSUER).replace(/\/+$/, '');
  const clientId = (env.HDTILT_CLIENT_ID || DEFAULT_CLIENT_ID).trim();
  const siteUrl = (env.NEXT_PUBLIC_APP_URL || DEFAULT_SITE_URL).replace(/\/+$/, '');
  if (!clientId) return null;
  return { issuer, clientId, siteUrl };
}

export const redirectUri = (cfg: HdtiltConfig): string => cfg.siteUrl + CALLBACK_PATH;

const b64url = (buf: Buffer): string => buf.toString('base64url');
const randomToken = (n = 24): string => b64url(randomBytes(n));

/** PKCE S256: the verifier stays in the cookie, the challenge travels to hdtilt. */
export function pkce(): { verifier: string; challenge: string } {
  const verifier = randomToken(32);
  const challenge = b64url(createHash('sha256').update(verifier).digest());
  return { verifier, challenge };
}

const hasControlChar = (v: string): boolean =>
  [...v].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f);

/** Same-site paths only; anything else falls back to the Live TV page. */
export function safeNext(next: unknown): string {
  if (typeof next !== 'string' || !next.startsWith('/') || next.length > 500) return RETURN_PATH;
  if (/^\/[\\/]/.test(next) || next.includes('\\') || hasControlChar(next)) return RETURN_PATH;
  return next;
}

export function newPendingAuth(next?: unknown): PendingAuth {
  const { verifier, challenge } = pkce();
  return { state: randomToken(24), verifier, next: safeNext(next), challenge };
}

export function encodePending(p: PendingAuth): string {
  return Buffer.from(JSON.stringify({ s: p.state, v: p.verifier, r: p.next })).toString('base64url');
}

export function decodePending(raw: string | undefined | null): PendingAuth | null {
  if (!raw) return null;
  try {
    const o = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as {
      s?: unknown;
      v?: unknown;
      r?: unknown;
    };
    if (!o || typeof o.s !== 'string' || typeof o.v !== 'string') return null;
    return { state: o.s, verifier: o.v, next: safeNext(o.r) };
  } catch {
    return null;
  }
}

/** Constant-time state compare (guards against a timing side channel). */
export function stateMatches(expected: unknown, got: unknown): boolean {
  if (typeof expected !== 'string' || typeof got !== 'string' || expected.length !== got.length) {
    return false;
  }
  return timingSafeEqual(Buffer.from(expected), Buffer.from(got));
}

export function authorizeUrl(cfg: HdtiltConfig, p: PendingAuth): string {
  const u = new URL(`${cfg.issuer}/oauth/authorize`);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('client_id', cfg.clientId);
  u.searchParams.set('redirect_uri', redirectUri(cfg));
  u.searchParams.set('state', p.state);
  if (p.challenge) u.searchParams.set('code_challenge', p.challenge);
  u.searchParams.set('code_challenge_method', 'S256');
  // No scope param: hdtilt defines no scopes (it rejects an unknown one with
  // "unknown scope"), and the token grants the owner their own /api/library
  // regardless -- same as the hdtilt CLI, which sends none.
  return u.toString();
}

const UA = { 'user-agent': 'bittorrented (+https://bittorrented.com)' };

/** Exchange the authorization code for tokens (public client: no secret). */
export async function exchangeCode(
  cfg: HdtiltConfig,
  code: string,
  verifier: string
): Promise<HdtiltTokenResponse> {
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri(cfg),
    client_id: cfg.clientId,
    code_verifier: verifier,
  });
  const r = await fetch(`${cfg.issuer}/oauth/token`, {
    method: 'POST',
    headers: { ...UA, 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body,
    signal: AbortSignal.timeout(20_000),
  });
  if (!r.ok) throw new Error(`hdtilt token exchange failed (${r.status})`);
  return (await r.json()) as HdtiltTokenResponse;
}

/** Trade a refresh token for a fresh access token when the old one lapses. */
export async function refreshAccess(
  cfg: HdtiltConfig,
  refreshToken: string
): Promise<HdtiltTokenResponse> {
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: cfg.clientId,
  });
  const r = await fetch(`${cfg.issuer}/oauth/token`, {
    method: 'POST',
    headers: { ...UA, 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body,
    signal: AbortSignal.timeout(20_000),
  });
  if (!r.ok) throw new Error(`hdtilt token refresh failed (${r.status})`);
  return (await r.json()) as HdtiltTokenResponse;
}

export class HdtiltExpiredError extends Error {
  code = 'expired' as const;
  constructor(message = 'hdtilt session expired') {
    super(message);
    this.name = 'HdtiltExpiredError';
  }
}

/** The user's library: { version, data: { playlists:[{id,name,source}], ... } }. */
export async function fetchLibrary(cfg: HdtiltConfig, accessToken: string): Promise<HdtiltLibrary> {
  const r = await fetch(`${cfg.issuer}/api/library`, {
    headers: { ...UA, authorization: `Bearer ${accessToken}`, accept: 'application/json' },
    signal: AbortSignal.timeout(30_000),
  });
  if (r.status === 401) throw new HdtiltExpiredError();
  if (!r.ok) throw new Error(`hdtilt library read failed (${r.status})`);
  return (await r.json()) as HdtiltLibrary;
}

/** Revoke the stored access token at hdtilt (best effort; never throws). */
export async function revoke(cfg: HdtiltConfig, token: string | null | undefined): Promise<void> {
  if (!token) return;
  await fetch(`${cfg.issuer}/oauth/revoke`, {
    method: 'POST',
    headers: { ...UA, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token, client_id: cfg.clientId }),
    signal: AbortSignal.timeout(10_000),
  }).catch(() => {});
}

/** Milliseconds-since-epoch expiry from `expires_in`, with a 60s safety margin. */
export const expiryFrom = (expiresIn: unknown): number | null =>
  Number.isFinite(Number(expiresIn)) ? Date.now() + (Number(expiresIn) - 60) * 1000 : null;

/**
 * Turn an hdtilt library source into an M3U URL the playlist pipeline understands.
 *
 * hdtilt stores a source as a string, an `{ url }`, or an Xtream login
 * `{ server, username, password }`. bittorrented's playlist flow only consumes
 * M3U URLs (channels are parsed from the M3U and streamed through
 * /api/iptv-proxy), so for an Xtream login we build the get.php m3u_plus URL.
 */
export function hdtiltSourceToUrl(source: HdtiltSource): string | null {
  if (typeof source === 'string') return source;
  if (!source || typeof source !== 'object') return null;
  if (typeof source.url === 'string') return source.url;
  const { server, username, password } = source;
  if (server && username && password) {
    const base = String(server).replace(/\/+$/, '');
    return `${base}/get.php?username=${encodeURIComponent(username)}&password=${encodeURIComponent(
      password
    )}&type=m3u_plus&output=ts`;
  }
  return null;
}
