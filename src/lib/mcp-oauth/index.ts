/**
 * OAuth 2.1 authorization server for the MCP server at /mcp, per the MCP authorization
 * spec: protected-resource metadata (RFC 9728), server metadata (RFC 8414), dynamic client
 * registration (RFC 7591), authorization code with PKCE S256 only, rotating refresh
 * tokens, revocation (RFC 7009), issuer identification (RFC 9207) and, for the command
 * line, the device grant (RFC 8628). Public clients only. Ported from ThreatCrush's
 * lib/mcp-oauth.ts, which ChatGPT and Claude already sign in to.
 *
 * A token reaches /mcp and nothing else: no other route reads it. What it may do there is
 * publish to /free-music, so it is only issued to an admin, and admin is checked again on
 * every call (src/app/mcp).
 *
 * Tables: supabase/migrations/20261230080000_mcp_publish.sql (hashes only).
 */
import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";

export const ACCESS_PREFIX = "bt_oat_";
export const REFRESH_PREFIX = "bt_ort_";
export const SCOPE = "mcp";
export const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
export const DEVICE_CLIENT = "bittorrented-music-cli";
export const DEVICE_TTL_S = 600;
export const ACCESS_TTL_S = 3600;
export const REFRESH_TTL_S = 90 * 24 * 3600;
export const CODE_TTL_S = 300;

const env = (name: string) => process.env[name];

/** The public origin, read at runtime (Next inlines literal process.env.X at build). */
export function siteOrigin(): string {
  return (env("NEXT_PUBLIC_APP_URL") || "https://bittorrented.com").replace(/\/+$/, "");
}

export const resourceUrl = (origin = siteOrigin()) => `${origin}/mcp`;
export const resourceMetadataUrl = (origin = siteOrigin()) => `${origin}/.well-known/oauth-protected-resource`;

export function protectedResourceMetadata(origin = siteOrigin()) {
  return {
    resource: resourceUrl(origin),
    authorization_servers: [origin],
    bearer_methods_supported: ["header"],
    scopes_supported: [SCOPE],
    resource_name: "BitTorrented",
    resource_documentation: `${origin}/free-music`,
  };
}

export function authorizationServerMetadata(origin = siteOrigin()) {
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    device_authorization_endpoint: `${origin}/oauth/device-code`,
    token_endpoint: `${origin}/oauth/token`,
    registration_endpoint: `${origin}/oauth/register`,
    revocation_endpoint: `${origin}/oauth/revoke`,
    authorization_response_iss_parameter_supported: true,
    scopes_supported: [SCOPE],
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token", DEVICE_GRANT],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
    service_documentation: `${origin}/free-music`,
  };
}

/** For clients that only look for OpenID discovery. No id_token is issued. */
export const openidConfiguration = (origin = siteOrigin()) => ({
  ...authorizationServerMetadata(origin),
  subject_types_supported: ["public"],
  id_token_signing_alg_values_supported: ["RS256"],
});

/** CORS for the metadata, registration, token and revoke endpoints: no cookies are involved. */
export const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "authorization, content-type, mcp-protocol-version",
  "access-control-max-age": "86400",
};

// ─── Secrets ───

export const hashToken = (secret: string) => createHash("sha256").update(secret).digest("hex");
const secret = () => randomBytes(32).toString("base64url");

/** base64url(SHA-256(verifier)), constant-time against the stored challenge. */
export function pkceMatches(verifier: string, challenge: string): boolean {
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return false;
  const a = Buffer.from(createHash("sha256").update(verifier).digest("base64url"));
  const b = Buffer.from(challenge);
  return a.length === b.length && timingSafeEqual(a, b);
}

export const isS256Challenge = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9_-]{43}$/.test(v);

// ─── Redirect URIs ───

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** https anywhere (no fragment, no credentials), or http on a loopback host (RFC 8252). */
export function isAllowedRedirectUri(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 2000) return false;
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    return false;
  }
  if (u.hash || u.username || u.password) return false;
  if (u.protocol === "https:") return true;
  return u.protocol === "http:" && LOOPBACK.has(u.hostname);
}

/**
 * Exact match, except that a loopback redirect may use any port (RFC 8252
 * §7.3): Claude Code listens on whichever port is free.
 */
export function redirectUriMatches(registered: string[], asked: string): boolean {
  if (registered.includes(asked)) return true;
  let a: URL;
  try {
    a = new URL(asked);
  } catch {
    return false;
  }
  if (a.protocol !== "http:" || !LOOPBACK.has(a.hostname)) return false;
  return registered.some((r) => {
    try {
      const u = new URL(r);
      return u.protocol === "http:" && u.hostname === a.hostname && u.pathname === a.pathname && u.search === a.search;
    } catch {
      return false;
    }
  });
}

// ─── Errors ───

export class OAuthError extends Error {
  constructor(
    public code: string,
    message: string,
    public status = 400,
  ) {
    super(message);
  }
  body() {
    return { error: this.code, error_description: this.message };
  }
}

// ─── Clients (RFC 7591) ───

export interface OAuthClient {
  client_id: string;
  client_name: string;
  redirect_uris: string[];
}

const cleanName = (v: unknown) =>
  typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f<>]/g, "").trim().slice(0, 100) : "";

export async function registerClient(admin: SupabaseClient, body: Record<string, unknown>) {
  const uris = body.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > 20) {
    throw new OAuthError("invalid_redirect_uri", "redirect_uris must list 1 to 20 URIs");
  }
  for (const u of uris) {
    if (!isAllowedRedirectUri(u)) {
      throw new OAuthError("invalid_redirect_uri", `Not allowed: ${String(u).slice(0, 200)} (https, or http on localhost/127.0.0.1)`);
    }
  }
  // Whatever auth method was asked for, the answer says "none" (RFC 7591 lets the server decide).
  const grants = Array.isArray(body.grant_types) ? body.grant_types.map(String) : ["authorization_code", "refresh_token"];
  if (grants.some((g) => !["authorization_code", "refresh_token"].includes(g))) {
    throw new OAuthError("invalid_client_metadata", "grant_types may only be authorization_code and refresh_token");
  }
  const types = Array.isArray(body.response_types) ? body.response_types.map(String) : ["code"];
  if (types.some((t) => t !== "code")) throw new OAuthError("invalid_client_metadata", "response_types may only be code");

  const row = {
    client_id: `bt_client_${randomBytes(16).toString("hex")}`,
    client_name: cleanName(body.client_name) || "MCP client",
    redirect_uris: [...new Set(uris as string[])],
  };
  const { error } = await admin.from("mcp_oauth_clients").insert(row);
  if (error) throw new OAuthError("server_error", "Could not register the client", 500);
  return {
    ...row,
    client_id_issued_at: Math.floor(Date.now() / 1000),
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    scope: SCOPE,
  };
}

export async function getClient(admin: SupabaseClient, clientId: unknown): Promise<OAuthClient | null> {
  if (typeof clientId !== "string" || !/^[\w-]{1,100}$/.test(clientId)) return null;
  const { data } = await admin
    .from("mcp_oauth_clients")
    .select("client_id, client_name, redirect_uris")
    .eq("client_id", clientId)
    .maybeSingle();
  return (data as OAuthClient | null) ?? null;
}

// ─── Authorization request ───

export interface AuthorizeParams {
  response_type?: unknown;
  client_id?: unknown;
  redirect_uri?: unknown;
  code_challenge?: unknown;
  code_challenge_method?: unknown;
  state?: unknown;
  scope?: unknown; // read by nobody: see checkAuthorize
  resource?: unknown;
}

export type AuthorizeCheck =
  /** Unknown client or redirect: show the error, never redirect (RFC 6749 §4.1.2.1). */
  | { ok: false; error: string; description: string }
  /** The redirect is trusted but the request is bad: send the error back to the client. */
  | { ok: false; redirect: string }
  | { ok: true; client: OAuthClient; redirectUri: string; challenge: string; state: string | null };

export function errorRedirect(redirectUri: string, error: string, description: string, state: string | null): string {
  const u = new URL(redirectUri);
  u.searchParams.set("error", error);
  u.searchParams.set("error_description", description);
  if (state) u.searchParams.set("state", state);
  u.searchParams.set("iss", siteOrigin());
  return u.toString();
}

export async function checkAuthorize(admin: SupabaseClient, p: AuthorizeParams): Promise<AuthorizeCheck> {
  const client = await getClient(admin, p.client_id);
  if (!client || client.client_id === DEVICE_CLIENT) return { ok: false, error: "invalid_client", description: "Unknown client_id. Remove the connector and add it again." };
  const redirectUri = typeof p.redirect_uri === "string" && p.redirect_uri ? p.redirect_uri : client.redirect_uris.length === 1 ? client.redirect_uris[0] : "";
  if (!redirectUri || !redirectUriMatches(client.redirect_uris, redirectUri)) {
    return { ok: false, error: "invalid_request", description: "redirect_uri is not registered for this client." };
  }
  const state = typeof p.state === "string" && p.state ? p.state.slice(0, 1000) : null;
  const back = (error: string, description: string) => ({ ok: false as const, redirect: errorRedirect(redirectUri, error, description, state) });
  if (p.response_type !== "code") return back("unsupported_response_type", "response_type must be code");
  if (!isS256Challenge(p.code_challenge)) return back("invalid_request", "PKCE is required: code_challenge (S256)");
  if (p.code_challenge_method !== "S256") return back("invalid_request", "code_challenge_method must be S256");
  // There is one scope. Others a client adds (offline_access) are not granted, and the token answer says so.
  if (typeof p.resource === "string" && p.resource && !resourceMatches(p.resource)) return back("invalid_target", `resource must be ${resourceUrl()}`);
  return { ok: true, client, redirectUri, challenge: p.code_challenge, state };
}

/** The MCP resource, or the bare origin: ChatGPT sends the latter. */
function resourceMatches(value: string): boolean {
  try {
    const u = new URL(value);
    const r = new URL(resourceUrl());
    return u.origin === r.origin && ["", r.pathname].includes(u.pathname.replace(/\/+$/, ""));
  } catch {
    return false;
  }
}

/** Issue a single-use code for an approved request; returns the redirect with code + state. */
export async function issueCode(
  admin: SupabaseClient,
  check: Extract<AuthorizeCheck, { ok: true }>,
  userId: string,
): Promise<string> {
  const code = secret();
  const { error } = await admin.from("mcp_oauth_codes").insert({
    code_hash: hashToken(code),
    client_id: check.client.client_id,
    user_id: userId,
    redirect_uri: check.redirectUri,
    code_challenge: check.challenge,
    expires_at: new Date(Date.now() + CODE_TTL_S * 1000).toISOString(),
  });
  if (error) throw new OAuthError("server_error", "Could not issue an authorization code", 500);
  const u = new URL(check.redirectUri);
  u.searchParams.set("code", code);
  if (check.state) u.searchParams.set("state", check.state);
  u.searchParams.set("iss", siteOrigin());
  return u.toString();
}

// ─── Token endpoint ───

export interface TokenResponse {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  refresh_token: string;
  scope: string;
}

function newPair() {
  const access = ACCESS_PREFIX + secret();
  const refresh = REFRESH_PREFIX + secret();
  const now = Date.now();
  return {
    access,
    refresh,
    row: {
      access_hash: hashToken(access),
      refresh_hash: hashToken(refresh),
      access_expires_at: new Date(now + ACCESS_TTL_S * 1000).toISOString(),
      refresh_expires_at: new Date(now + REFRESH_TTL_S * 1000).toISOString(),
    },
  };
}

const respond = (access: string, refresh: string): TokenResponse => ({
  access_token: access,
  token_type: "Bearer",
  expires_in: ACCESS_TTL_S,
  refresh_token: refresh,
  scope: SCOPE,
});

export async function exchangeCode(admin: SupabaseClient, p: Record<string, unknown>): Promise<TokenResponse> {
  const code = typeof p.code === "string" ? p.code : "";
  const verifier = typeof p.code_verifier === "string" ? p.code_verifier : "";
  if (!code) throw new OAuthError("invalid_request", "code is required");
  if (!verifier) throw new OAuthError("invalid_request", "code_verifier is required (PKCE)");

  // Single use: the conditional update is the guard, so two racing requests cannot both redeem it.
  const { data: row } = await admin
    .from("mcp_oauth_codes")
    .update({ used_at: new Date().toISOString() })
    .eq("code_hash", hashToken(code))
    .is("used_at", null)
    .gt("expires_at", new Date().toISOString())
    .select("client_id, user_id, redirect_uri, code_challenge")
    .maybeSingle();
  if (!row) throw new OAuthError("invalid_grant", "The authorization code is invalid, expired or already used");
  if (typeof p.client_id === "string" && p.client_id && p.client_id !== row.client_id) {
    throw new OAuthError("invalid_grant", "The code was issued to another client");
  }
  if (p.redirect_uri !== row.redirect_uri) throw new OAuthError("invalid_grant", "redirect_uri does not match the authorization request");
  if (!pkceMatches(verifier, row.code_challenge)) throw new OAuthError("invalid_grant", "code_verifier does not match the code_challenge");

  return issueTokens(admin, row.client_id, row.user_id);
}

async function issueTokens(admin: SupabaseClient, clientId: string, userId: string) {
  const pair = newPair();
  const { error } = await admin.from("mcp_oauth_tokens").insert({
    client_id: clientId,
    user_id: userId,
    ...pair.row,
  });
  if (error) throw new OAuthError("server_error", "Could not issue tokens", 500);
  await admin.from("mcp_oauth_clients").update({ last_used_at: new Date().toISOString() }).eq("client_id", clientId);
  return respond(pair.access, pair.refresh);
}

/** RFC 8628, for our command line only. */
export async function exchangeDeviceCode(admin: SupabaseClient, p: Record<string, unknown>) {
  if (p.client_id !== DEVICE_CLIENT) throw new OAuthError("invalid_client", "Unknown device client");
  if (typeof p.device_code !== "string" || !p.device_code) throw new OAuthError("invalid_request", "device_code is required");
  const hash = hashToken(p.device_code);
  const { data, error } = await admin.from("mcp_oauth_device_codes")
    .select("status, expires_at").eq("device_hash", hash).maybeSingle();
  if (error) throw new OAuthError("server_error", "Could not check device approval", 500);
  if (!data || data.status === "consumed") throw new OAuthError("invalid_grant", "Invalid or used device code");
  if (Date.parse(data.expires_at) <= Date.now()) throw new OAuthError("expired_token", "Device code expired");
  if (data.status === "denied") throw new OAuthError("access_denied", "Device sign-in denied");
  if (data.status === "pending") throw new OAuthError("authorization_pending", "Waiting for approval");

  // Only the poll that changes approved -> consumed may mint a grant.
  const { data: claimed, error: claimError } = await admin.from("mcp_oauth_device_codes")
    .update({ status: "consumed" }).eq("device_hash", hash).eq("status", "approved")
    .gt("expires_at", new Date().toISOString()).select("user_id").maybeSingle();
  if (claimError) throw new OAuthError("server_error", "Could not claim device approval", 500);
  if (!claimed?.user_id) throw new OAuthError("invalid_grant", "Invalid or used device code");
  return issueTokens(admin, DEVICE_CLIENT, claimed.user_id);
}

export async function refreshTokens(admin: SupabaseClient, p: Record<string, unknown>): Promise<TokenResponse> {
  const refresh = typeof p.refresh_token === "string" ? p.refresh_token : "";
  if (!refresh.startsWith(REFRESH_PREFIX)) throw new OAuthError("invalid_grant", "The refresh token is invalid");
  const oldHash = hashToken(refresh);
  const { data: grant } = await admin
    .from("mcp_oauth_tokens")
    .select("id, client_id")
    .eq("refresh_hash", oldHash)
    .is("revoked_at", null)
    .gt("refresh_expires_at", new Date().toISOString())
    .maybeSingle();
  if (!grant) throw new OAuthError("invalid_grant", "The refresh token is invalid, expired or revoked");
  if (typeof p.client_id === "string" && p.client_id && p.client_id !== grant.client_id) {
    throw new OAuthError("invalid_grant", "The refresh token was issued to another client");
  }
  // Rotate in place, conditional on the old hash: a replayed refresh token loses the race.
  const pair = newPair();
  const { data: rotated } = await admin
    .from("mcp_oauth_tokens")
    .update(pair.row)
    .eq("id", grant.id)
    .eq("refresh_hash", oldHash)
    .select("id")
    .maybeSingle();
  if (!rotated) throw new OAuthError("invalid_grant", "The refresh token was already used");
  return respond(pair.access, pair.refresh);
}

/** RFC 7009: always 200, whether or not the token was known. Ends the whole grant. */
export async function revokeToken(admin: SupabaseClient, token: string): Promise<void> {
  const col = token.startsWith(ACCESS_PREFIX) ? "access_hash" : token.startsWith(REFRESH_PREFIX) ? "refresh_hash" : null;
  if (!col) return;
  await admin.from("mcp_oauth_tokens").update({ revoked_at: new Date().toISOString() }).eq(col, hashToken(token)).is("revoked_at", null);
}

// ─── Device sign-in (RFC 8628) ───

/** No vowels and nothing that reads as something else. */
const CODE_LETTERS = "BCDFGHJKLMNPQRSTVWXZ";
const userCode = () => {
  const eight = Array.from({ length: 8 }, () => CODE_LETTERS[randomInt(CODE_LETTERS.length)]).join("");
  return `${eight.slice(0, 4)}-${eight.slice(4)}`;
};
export const isUserCode = (v: unknown): v is string => typeof v === "string" && /^[A-Z]{4}-[A-Z]{4}$/.test(v);

export async function startDevice(admin: SupabaseClient, clientId: unknown) {
  if (clientId !== DEVICE_CLIENT) throw new OAuthError("invalid_client", "Device sign-in is for the bittorrented-music command line");
  const device = secret();
  const code = userCode();
  await admin.from("mcp_oauth_device_codes").delete().lt("expires_at", new Date().toISOString());
  const { error } = await admin.from("mcp_oauth_device_codes").insert({
    device_hash: hashToken(device),
    user_code_hash: hashToken(code),
    expires_at: new Date(Date.now() + DEVICE_TTL_S * 1000).toISOString(),
  });
  if (error) throw new OAuthError("temporarily_unavailable", "Try again in a moment", 503);
  const uri = `${siteOrigin()}/oauth/device`;
  return { device_code: device, user_code: code, verification_uri: uri, verification_uri_complete: `${uri}?user_code=${code}`, expires_in: DEVICE_TTL_S, interval: 5 };
}

/** The signed-in person's answer. False when the code is unknown, used or too old. */
export async function decideDevice(admin: SupabaseClient, code: string, userId: string, approve: boolean): Promise<boolean> {
  const { data } = await admin
    .from("mcp_oauth_device_codes")
    .update(approve ? { status: "approved", user_id: userId } : { status: "denied" })
    .eq("user_code_hash", hashToken(code))
    .eq("status", "pending")
    .gt("expires_at", new Date().toISOString())
    .select("status")
    .maybeSingle();
  return Boolean(data);
}

// ─── Resolving an access token ───

/** The account behind a live access token, else null. */
export async function resolveAccessToken(admin: SupabaseClient, authorization: string | null): Promise<string | null> {
  const token = /^Bearer (\S+)$/i.exec(authorization ?? "")?.[1] ?? "";
  if (!token.startsWith(ACCESS_PREFIX)) return null;
  const { data: grant } = await admin
    .from("mcp_oauth_tokens")
    .select("id, user_id, last_used_at")
    .eq("access_hash", hashToken(token))
    .is("revoked_at", null)
    .gt("access_expires_at", new Date().toISOString())
    .maybeSingle();
  if (!grant) return null;
  if (!grant.last_used_at || Date.now() - Date.parse(grant.last_used_at) > 60_000) {
    await admin.from("mcp_oauth_tokens").update({ last_used_at: new Date().toISOString() }).eq("id", grant.id);
  }
  return grant.user_id as string;
}
